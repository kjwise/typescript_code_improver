/*
 * Intent: Run a guarded per-file loop that adds or fixes intent headers in production code.
 * Purpose: Coordinates discovery, prompt rendering, AI edits, header validation, and retry/test gating in `main`.
 * Mappings: `process.env` + discovered file paths -> validated file edits; key dependencies: `discoverFilesWithReport`, `runAgentCommand`, `runShellCommandCapture`.
 * Side effects: Reads/writes repository files, may change `process.cwd()`, executes shell/agent commands, and logs to stdout/stderr.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { discoverFilesWithReport } from "../discover";
import { buildTemplateVars } from "../template";
import {
  advanceGitScopeGuardBaseline,
  createGitScopeGuard,
  detectUnauthorizedGitChanges,
  getToolRoot,
  GitScopeGuard,
  loadPromptTemplateFromFile,
  parseBoolean,
  parsePositiveInt,
  readFileText,
  renderPromptTemplate,
  resolveTraversalOptions,
  resolveRepoCwd,
  restoreUnauthorizedGitChanges,
  runAgentCommand,
  runShellCommandCapture
} from "./shared";

const DEFAULT_PROMPT_FILE = "prompts/intent-header.md";
const DEFAULT_TEST_CMD = "make test";
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASELINE_TESTS = false;

interface IntentOptions {
  cwd: string;
  targets: string[];
  extensions: string[];
  ignoreNames: string[];
  promptTemplate: string;
  agentCommand: string;
  testCommand: string;
  maxAttempts: number;
  failFast: boolean;
  dryRun: boolean;
  testOutputLimitChars: number;
  baselineTests: boolean;
  enforceScope: boolean;
}

interface TestBaseline {
  contentsByPath: Map<string, string>;
}

interface TestDrift {
  added: string[];
  removed: string[];
  modified: string[];
}

function sortByPath(values: string[]): string[] {
  return values.slice().sort((a, b) => a.localeCompare(b));
}

function hasTestDrift(drift: TestDrift): boolean {
  return drift.added.length > 0 || drift.removed.length > 0 || drift.modified.length > 0;
}

async function safeReadFile(filePath: string): Promise<string | null> {
  try {
    return await readFileText(filePath);
  } catch {
    return null;
  }
}

async function restoreFileContent(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

async function restoreFileIfChanged(
  filePath: string,
  previousContent: string
): Promise<void> {
  const current = await safeReadFile(filePath);
  if (current === previousContent) {
    return;
  }
  await restoreFileContent(filePath, previousContent);
}

async function loadOptions(env: NodeJS.ProcessEnv): Promise<IntentOptions> {
  const initialCwd = process.cwd();
  const repoCwd = await resolveRepoCwd(env, initialCwd);
  if (repoCwd !== initialCwd) {
    process.chdir(repoCwd);
  }

  const traversal = resolveTraversalOptions(env);
  const cwd = process.cwd();

  const toolRoot = getToolRoot();
  const promptFileRaw = env.INTENT_PROMPT_FILE?.trim();
  const promptPath = promptFileRaw
    ? path.resolve(cwd, promptFileRaw)
    : path.resolve(toolRoot, DEFAULT_PROMPT_FILE);

  const promptTemplate = await loadPromptTemplateFromFile(promptPath, cwd, env);

  const maxAttempts = parsePositiveInt(env.INTENT_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS);
  const testOutputLimitChars = parsePositiveInt(env.TEST_OUTPUT_LIMIT_CHARS, 20_000);
  const baselineTests = parseBoolean(
    env.INTENT_BASELINE_TESTS,
    DEFAULT_BASELINE_TESTS
  );

  return {
    cwd,
    targets: traversal.targets,
    extensions: traversal.extensions,
    ignoreNames: traversal.ignoreNames,
    promptTemplate,
    agentCommand: env.AI_AGENT_CMD ?? "",
    testCommand: env.TEST_CMD ?? DEFAULT_TEST_CMD,
    maxAttempts,
    failFast: parseBoolean(env.FAIL_FAST, true),
    dryRun: parseBoolean(env.PROCESS_DRY_RUN, false),
    testOutputLimitChars,
    baselineTests,
    enforceScope: parseBoolean(env.ENFORCE_SCOPE, true)
  };
}

async function createTestBaseline(testFiles: string[]): Promise<TestBaseline> {
  const contentsByPath = new Map<string, string>();
  for (const testFile of testFiles) {
    const content = await safeReadFile(testFile);
    contentsByPath.set(testFile, content ?? "");
  }
  return { contentsByPath };
}

async function detectTestDrift(
  options: IntentOptions,
  baseline: TestBaseline
): Promise<TestDrift> {
  const discovery = await discoverFilesWithReport({
    cwd: options.cwd,
    targets: options.targets,
    extensions: options.extensions,
    ignoreNames: options.ignoreNames,
    excludeTests: true
  });

  const currentSet = new Set(discovery.skippedTestFiles);
  const baselineSet = new Set(baseline.contentsByPath.keys());
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];

  for (const baselinePath of baselineSet) {
    if (!currentSet.has(baselinePath)) {
      removed.push(baselinePath);
      continue;
    }

    const baselineContent = baseline.contentsByPath.get(baselinePath);
    if (baselineContent === undefined) {
      continue;
    }

    const currentContent = await safeReadFile(baselinePath);
    if (currentContent === null || currentContent !== baselineContent) {
      modified.push(baselinePath);
    }
  }

  for (const currentPath of currentSet) {
    if (!baselineSet.has(currentPath)) {
      added.push(currentPath);
    }
  }

  return {
    added: sortByPath(added),
    removed: sortByPath(removed),
    modified: sortByPath(modified)
  };
}

async function restoreTestsToBaseline(
  baseline: TestBaseline,
  drift: TestDrift
): Promise<void> {
  const pathsToRestore = [...drift.removed, ...drift.modified];
  for (const testPath of pathsToRestore) {
    const baselineContent = baseline.contentsByPath.get(testPath);
    if (baselineContent === undefined) {
      continue;
    }
    await fs.mkdir(path.dirname(testPath), { recursive: true });
    await fs.writeFile(testPath, baselineContent, "utf8");
  }

  for (const testPath of drift.added) {
    await fs.rm(testPath, { force: true });
  }
}

function printDriftDetails(cwd: string, drift: TestDrift): void {
  if (!hasTestDrift(drift)) {
    return;
  }

  process.stderr.write("[warn] test files were changed; restoring baseline\n");
  for (const filePath of drift.modified) {
    process.stderr.write(`  modified: ${path.relative(cwd, filePath)}\n`);
  }
  for (const filePath of drift.removed) {
    process.stderr.write(`  removed: ${path.relative(cwd, filePath)}\n`);
  }
  for (const filePath of drift.added) {
    process.stderr.write(`  added: ${path.relative(cwd, filePath)}\n`);
  }
}

function toRelPath(cwd: string, filePath: string): string {
  const relPath = path.relative(cwd, filePath) || path.basename(filePath);
  return relPath.replaceAll(path.sep, "/");
}

const DIRECTIVE_LINE = /^['"]use (client|server|strict)['"];?\s*$/i;

function collectPreambleCommentBlocks(
  content: string,
  maxLines: number = 200
): string[] {
  const normalized = content.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const blocks: string[] = [];

  // Ignore BOM if present.
  if (lines.length > 0 && lines[0]?.startsWith("\uFEFF")) {
    lines[0] = lines[0].slice(1);
  }

  let index = 0;
  if (lines[0]?.startsWith("#!")) {
    index = 1;
  }

  while (index < lines.length && index < maxLines) {
    const rawLine = lines[index] ?? "";
    const trimmed = rawLine.trim();

    if (trimmed === "") {
      index += 1;
      continue;
    }

    if (DIRECTIVE_LINE.test(trimmed)) {
      index += 1;
      continue;
    }

    const trimmedLeft = rawLine.trimStart();

    if (trimmedLeft.startsWith("//")) {
      const start = index;
      index += 1;
      while (index < lines.length && index < maxLines) {
        const next = lines[index] ?? "";
        const nextTrimmed = next.trim();
        if (nextTrimmed === "") {
          break;
        }
        if (!next.trimStart().startsWith("//")) {
          break;
        }
        index += 1;
      }
      blocks.push(lines.slice(start, index).join("\n"));
      continue;
    }

    if (trimmedLeft.startsWith("/*")) {
      const start = index;
      index += 1;
      while (index < lines.length && index < maxLines) {
        if ((lines[index] ?? "").includes("*/")) {
          index += 1;
          break;
        }
        index += 1;
      }
      blocks.push(lines.slice(start, index).join("\n"));
      continue;
    }

    break;
  }

  return blocks;
}

function validateIntentHeader(content: string): string[] {
  const issues: string[] = [];
  const blocks = collectPreambleCommentBlocks(content);
  const lowerBlocks = blocks.map((value) => value.toLowerCase());

  const requiredLabels = ["intent:", "purpose:", "mappings:"];
  const headerBlocks = lowerBlocks.filter((block) =>
    requiredLabels.some((label) => block.includes(label))
  );

  const headerLikeBlocks = lowerBlocks.filter((block) => {
    const lineCount = block.split("\n").length;
    if (lineCount > 25) {
      return false;
    }
    if (block.includes("copyright") || block.includes("license")) {
      return false;
    }
    return [
      "intent:",
      "intention:",
      "purpose:",
      "overview:",
      "mappings:",
      "mapping:",
      "side effects:",
      "side effect:",
      "exports:"
    ].some((marker) => block.includes(marker));
  });

  if (headerLikeBlocks.length > 1) {
    issues.push(
      "Multiple header-like comment blocks found near the top of the file; consolidate into a single file header."
    );
  }

  if (headerBlocks.length === 0) {
    issues.push(
      "Missing top-of-file documentation header containing: Intent:, Purpose:, and Mappings:."
    );
    return issues;
  }

  if (headerBlocks.length > 1) {
    issues.push(
      "Multiple top-of-file header blocks include Intent:/Purpose:/Mappings:; consolidate into a single header."
    );
    return issues;
  }

  const header = headerBlocks[0] ?? "";
  for (const label of requiredLabels) {
    if (!header.includes(label)) {
      issues.push(`Header is missing required label: ${label}`);
    }
  }

  const nonEmptyLines = header
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (nonEmptyLines.length > 14) {
    issues.push("Header is too long; keep it concise (prefer ~4-8 lines).");
  }

  return issues;
}

async function runTests(
  options: IntentOptions
): Promise<{ exitCode: number; output: string }> {
  process.stdout.write(`[tests] ${options.testCommand}\n`);
  const result = await runShellCommandCapture(
    options.testCommand,
    options.cwd,
    process.env,
    options.dryRun,
    options.testOutputLimitChars
  );
  return { exitCode: result.exitCode, output: result.combined };
}

async function main(): Promise<void> {
  const options = await loadOptions(process.env);

  if (!options.dryRun && !options.agentCommand) {
    throw new Error(
      "AI_AGENT_CMD is required. Example: AI_AGENT_CMD='codex exec {prompt}'"
    );
  }

  const discovery = await discoverFilesWithReport({
    cwd: options.cwd,
    targets: options.targets,
    extensions: options.extensions,
    ignoreNames: options.ignoreNames,
    excludeTests: true
  });

  if (discovery.runnableFiles.length === 0) {
    process.stderr.write("[warn] No production files matched the provided filters.\n");
    process.exitCode = 1;
    return;
  }

  const baseline = await createTestBaseline(discovery.skippedTestFiles);
  let scopeGuard: GitScopeGuard | null = options.enforceScope
    ? await createGitScopeGuard(options.cwd)
    : null;
  if (options.enforceScope && scopeGuard === null) {
    process.stderr.write(
      "[warn] scope enforcement requested but git baseline is unavailable; proceeding without git scope guard\n"
    );
  }
  if (scopeGuard !== null) {
    process.stdout.write("[info] git scope guard enabled (new changes limited per attempt)\n");
  }

  if (!options.dryRun && options.baselineTests) {
    const baselineTests = await runTests(options);
    if (baselineTests.exitCode !== 0) {
      process.stderr.write(
        `[fatal] baseline tests are failing (exit ${baselineTests.exitCode}); aborting\n`
      );
      process.exit(1);
    }
  }

  process.stdout.write(
    `[info] processing ${discovery.runnableFiles.length} production file(s)\n`
  );
  process.stdout.write(
    `[info] enforcing unchanged tests for ${baseline.contentsByPath.size} discovered test file(s)\n`
  );

  const files = discovery.runnableFiles.slice().sort((a, b) => a.localeCompare(b));
  const failedFiles: string[] = [];

  for (let index = 0; index < files.length; index += 1) {
    const filePath = files[index];
    const relPath = path.relative(options.cwd, filePath) || filePath;
    process.stdout.write(`[${index + 1}/${files.length}] ${relPath}\n`);

    const initialContent = await safeReadFile(filePath);
    if (initialContent === null) {
      process.stderr.write(`[fail] file missing or unreadable: ${relPath}\n`);
      failedFiles.push(filePath);
      if (options.failFast) {
        break;
      }
      continue;
    }
    let lastKnownGoodContent = initialContent;

    let lastTestExitCode = "";
    let lastTestOutput = "";
    let succeeded = false;

    for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
      const before = await safeReadFile(filePath);
      if (before === null) {
        process.stderr.write(`[fail] file missing or unreadable: ${relPath}\n`);
        await restoreFileIfChanged(filePath, lastKnownGoodContent);
        break;
      }

      const vars = buildTemplateVars(filePath, options.cwd);
      const prompt = renderPromptTemplate(options.promptTemplate, {
        FILE_PATH: vars.path,
        FILE_RELPATH: vars.relpath,
        FILE_DIR: vars.dir,
        FILE_NAME: vars.name,
        FILE_STEM: vars.stem,
        FILE_EXT: vars.ext,
        TEST_CMD: options.testCommand,
        TEST_EXIT_CODE: lastTestExitCode,
        TEST_OUTPUT: lastTestOutput,
        ATTEMPT: String(attempt),
        MAX_ATTEMPTS: String(options.maxAttempts)
      });

      process.stdout.write(`[intent] attempt ${attempt}/${options.maxAttempts}\n`);

      const agentExitCode = await runAgentCommand({
        commandTemplate: options.agentCommand || "echo {prompt}",
        cwd: options.cwd,
        filePath,
        prompt,
        dryRun: options.dryRun
      });
      if (agentExitCode !== 0) {
        process.stderr.write(`[warn] AI command failed with exit code ${agentExitCode}\n`);
        lastTestExitCode = `agent-${agentExitCode}`;
        lastTestOutput = "AI command failed before validation checks.";
        await restoreFileIfChanged(filePath, before);
        continue;
      }

      if (!options.dryRun && scopeGuard !== null) {
        const unauthorized = await detectUnauthorizedGitChanges(scopeGuard, [
          toRelPath(options.cwd, filePath)
        ]);
        if (unauthorized === null) {
          process.stderr.write(
            "[warn] git scope check failed; preserving existing behavior for this attempt\n"
          );
        } else if (unauthorized.length > 0) {
          process.stderr.write(
            `[warn] scope violation: AI changed files outside target (${relPath}); restoring\n`
          );
          for (const unauthorizedPath of unauthorized) {
            process.stderr.write(`  unauthorized: ${unauthorizedPath}\n`);
          }
          await restoreUnauthorizedGitChanges(scopeGuard, unauthorized);
          await restoreFileIfChanged(filePath, before);
          lastTestExitCode = "scope-violation";
          lastTestOutput = [
            "Unauthorized file changes were reverted:",
            ...unauthorized
          ].join("\n");
          continue;
        }
      }

      const drift = await detectTestDrift(options, baseline);
      if (hasTestDrift(drift)) {
        printDriftDetails(options.cwd, drift);
        await restoreTestsToBaseline(baseline, drift);
        await restoreFileIfChanged(filePath, before);
        lastTestExitCode = "test-drift";
        lastTestOutput = "AI modified test files; baseline was restored.";
        continue;
      }

      const after = await safeReadFile(filePath);
      if (after === null) {
        process.stderr.write(`[warn] target file became unreadable after edit: ${relPath}\n`);
        await restoreFileIfChanged(filePath, before);
        lastTestExitCode = "unreadable";
        lastTestOutput = "Target file became unreadable after edit.";
        continue;
      }

      if (!options.dryRun) {
        const headerIssues = validateIntentHeader(after);
        if (headerIssues.length > 0) {
          lastTestExitCode = "header-invalid";
          lastTestOutput = headerIssues.join("\n");
          process.stderr.write(
            `[warn] header validation failed for ${relPath}; retrying\n`
          );
          await restoreFileIfChanged(filePath, before);
          continue;
        }
      }

      const fileEdited = after !== before;
      if (!fileEdited) {
        process.stdout.write("[info] no edit produced; continuing\n");
        succeeded = true;
        break;
      }

      const testResult = await runTests(options);
      if (testResult.exitCode === 0) {
        lastKnownGoodContent = after;
        succeeded = true;
        break;
      }

      lastTestExitCode = String(testResult.exitCode);
      lastTestOutput = testResult.output;
      process.stderr.write(
        `[warn] tests failed after editing ${relPath} (exit ${testResult.exitCode})\n`
      );
      await restoreFileIfChanged(filePath, before);
    }

    const endDrift = await detectTestDrift(options, baseline);
    if (hasTestDrift(endDrift)) {
      printDriftDetails(options.cwd, endDrift);
      await restoreTestsToBaseline(baseline, endDrift);
      await restoreFileIfChanged(filePath, lastKnownGoodContent);
      process.stderr.write("[warn] test drift detected and restored\n");
      succeeded = false;
    }

    if (succeeded && scopeGuard !== null) {
      const advanced = await advanceGitScopeGuardBaseline(scopeGuard);
      if (!advanced) {
        process.stderr.write(
          "[warn] failed to advance git scope baseline; disabling scope guard for remaining files\n"
        );
        scopeGuard = null;
      }
    }

    if (!succeeded) {
      await restoreFileIfChanged(filePath, lastKnownGoodContent);
      failedFiles.push(filePath);
      if (options.failFast) {
        break;
      }
    }
  }

  if (failedFiles.length > 0) {
    process.stderr.write(`[done] failed files: ${failedFiles.length}\n`);
    for (const failedFile of failedFiles) {
      process.stderr.write(`  - ${path.relative(options.cwd, failedFile)}\n`);
    }
    process.exitCode = 1;
    return;
  }

  process.stdout.write("[done] intent headers applied successfully\n");
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[fatal] ${message}\n`);
  process.exit(1);
});
