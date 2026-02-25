/**
 * Intent: Run a bounded AI refactor loop that shrinks oversized production files safely.
 * Purpose: Finds non-test files over `WORD_LIMIT` and retries `runAgentCommand` edits until each file passes tests or reaches `REF_MAX_ATTEMPTS`.
 * Mappings: `process.env` + `discoverFilesWithReport(...)` results -> updated source files + `process.exitCode`; key deps: `discoverFilesWithReport`, `buildTemplateVars`, `runAgentCommand`, and git scope helpers in `./shared`.
 * Side effects: Changes process cwd, reads/writes repo files, runs shell/test commands, invokes an AI command, and logs to stdout/stderr.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { discoverFilesWithReport } from "../discover";
import { buildTemplateVars } from "../template";
import {
  advanceGitScopeGuardBaseline,
  buildScopeAllowlistForAttempt,
  captureGitChangeSnapshot,
  countWordsInFile,
  createGitScopeGuard,
  detectUnauthorizedGitChanges,
  deterministicWordCount,
  getToolRoot,
  GitScopeGuard,
  isLikelyTestRelPath,
  loadPromptTemplateFromFile,
  parseBoolean,
  parsePositiveInt,
  readFileText,
  renderPromptTemplate,
  resolveTraversalOptions,
  resolveRepoCwd,
  restoreGitChangesSinceSnapshot,
  runAgentCommand,
  runShellCommand,
  runShellCommandCapture
} from "./shared";

const DEFAULT_PROMPT_FILE = "prompts/refactor-word-limit.md";
const DEFAULT_TEST_CMD = "make test";
const DEFAULT_WORD_LIMIT = 600;
const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_SCOPE_MAX_NON_TARGET_LINE_LOSS = 30;

interface RefactorOptions {
  cwd: string;
  targets: string[];
  extensions: string[];
  ignoreNames: string[];
  wordLimit: number;
  maxAttempts: number;
  testCommand: string;
  promptTemplate: string;
  agentCommand: string;
  dryRun: boolean;
  testOutputLimitChars: number;
  enforceScope: boolean;
  scopeAllowAdditionalFiles: boolean;
  scopeMaxAdditionalFiles: number;
  scopeMaxNonTargetLineLoss: number;
}

interface TestBaseline {
  contentsByPath: Map<string, string>;
}

interface TestDrift {
  added: string[];
  removed: string[];
  modified: string[];
}

interface CandidateFile {
  filePath: string;
  wordCount: number;
}

interface NonTargetLineLossViolation {
  maxAllowed: number;
  totalLineLoss: number;
  perFileLosses: Array<{ relPath: string; lineLoss: number }>;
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

async function rollbackAttemptChanges(
  scopeGuard: GitScopeGuard | null,
  attemptScopeSnapshot: Set<string> | null,
  filePath: string,
  previousContent: string
): Promise<void> {
  if (scopeGuard !== null && attemptScopeSnapshot !== null) {
    const restored = await restoreGitChangesSinceSnapshot(
      scopeGuard,
      attemptScopeSnapshot
    );
    if (restored !== null) {
      return;
    }
    process.stderr.write(
      "[warn] git rollback failed; restoring target file only for this attempt\n"
    );
  }
  await restoreFileIfChanged(filePath, previousContent);
}

function hasTestDrift(drift: TestDrift): boolean {
  return drift.added.length > 0 || drift.removed.length > 0 || drift.modified.length > 0;
}

function sortByPath(values: string[]): string[] {
  return values.slice().sort((a, b) => a.localeCompare(b));
}

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/");
}

function resolveFromRelPath(cwd: string, relPath: string): string {
  return path.resolve(cwd, ...relPath.split("/"));
}

function deterministicLineCount(content: string | null): number {
  if (!content) {
    return 0;
  }
  const normalized = content.replace(/\r\n/g, "\n");
  if (!normalized) {
    return 0;
  }
  return normalized.endsWith("\n")
    ? normalized.slice(0, normalized.length - 1).split("\n").length
    : normalized.split("\n").length;
}

async function captureSiblingScopeBaseline(
  options: RefactorOptions,
  targetFilePath: string
): Promise<Map<string, string | null>> {
  const baseline = new Map<string, string | null>();
  const targetDir = path.dirname(targetFilePath);
  let entries: Array<{ name: string; isFile: boolean }> = [];
  try {
    const dirEntries = await fs.readdir(targetDir, { withFileTypes: true });
    entries = dirEntries.map((entry) => ({ name: entry.name, isFile: entry.isFile() }));
  } catch {
    return baseline;
  }

  const allowedExtensions = new Set(options.extensions.map((ext) => ext.toLowerCase()));
  for (const entry of entries) {
    if (!entry.isFile) {
      continue;
    }

    const siblingPath = path.join(targetDir, entry.name);
    if (siblingPath === targetFilePath) {
      continue;
    }

    const siblingRelPath = normalizeRelPath(path.relative(options.cwd, siblingPath));
    if (isLikelyTestRelPath(siblingRelPath)) {
      continue;
    }

    if (allowedExtensions.size > 0) {
      const siblingExt = path.extname(siblingPath).toLowerCase();
      if (!allowedExtensions.has(siblingExt)) {
        continue;
      }
    }

    baseline.set(siblingRelPath, await safeReadFile(siblingPath));
  }

  return baseline;
}

async function detectNonTargetLineLossViolation(
  options: RefactorOptions,
  allowedRelPaths: string[],
  targetRelPath: string,
  baseline: Map<string, string | null>
): Promise<NonTargetLineLossViolation | null> {
  const losses: Array<{ relPath: string; lineLoss: number }> = [];
  let totalLineLoss = 0;

  for (const relPath of allowedRelPaths) {
    if (relPath === targetRelPath) {
      continue;
    }

    const beforeContent = baseline.get(relPath) ?? null;
    const afterContent = await safeReadFile(resolveFromRelPath(options.cwd, relPath));
    const lineLoss = Math.max(
      0,
      deterministicLineCount(beforeContent) - deterministicLineCount(afterContent)
    );
    if (lineLoss <= 0) {
      continue;
    }

    losses.push({ relPath, lineLoss });
    totalLineLoss += lineLoss;
  }

  if (totalLineLoss <= options.scopeMaxNonTargetLineLoss) {
    return null;
  }

  losses.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return {
    maxAllowed: options.scopeMaxNonTargetLineLoss,
    totalLineLoss,
    perFileLosses: losses
  };
}

async function loadOptions(env: NodeJS.ProcessEnv): Promise<RefactorOptions> {
  const initialCwd = process.cwd();
  const repoCwd = await resolveRepoCwd(env, initialCwd);
  if (repoCwd !== initialCwd) {
    process.chdir(repoCwd);
  }

  const traversal = resolveTraversalOptions(env);
  const cwd = process.cwd();
  const wordLimit = parsePositiveInt(env.WORD_LIMIT, DEFAULT_WORD_LIMIT);
  const maxAttempts = parsePositiveInt(env.REF_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS);
  const testOutputLimitChars = parsePositiveInt(env.TEST_OUTPUT_LIMIT_CHARS, 20_000);

  const toolRoot = getToolRoot();
  const promptFileRaw = env.REFACTOR_PROMPT_FILE?.trim();
  const promptPath = promptFileRaw
    ? path.resolve(cwd, promptFileRaw)
    : path.resolve(toolRoot, DEFAULT_PROMPT_FILE);

  const promptTemplate = await loadPromptTemplateFromFile(promptPath, cwd, env);

  return {
    cwd,
    targets: traversal.targets,
    extensions: traversal.extensions,
    ignoreNames: traversal.ignoreNames,
    wordLimit,
    maxAttempts,
    testCommand: env.TEST_CMD ?? DEFAULT_TEST_CMD,
    promptTemplate,
    agentCommand: env.AI_AGENT_CMD ?? "",
    dryRun: parseBoolean(env.PROCESS_DRY_RUN, false),
    testOutputLimitChars,
    enforceScope: parseBoolean(env.ENFORCE_SCOPE, true),
    scopeAllowAdditionalFiles: parseBoolean(env.SCOPE_ALLOW_ADDITIONAL_FILES, false),
    scopeMaxAdditionalFiles: parsePositiveInt(env.SCOPE_MAX_ADDITIONAL_FILES, 3),
    scopeMaxNonTargetLineLoss: parsePositiveInt(
      env.SCOPE_MAX_NON_TARGET_LINE_LOSS,
      DEFAULT_SCOPE_MAX_NON_TARGET_LINE_LOSS
    )
  };
}

async function createTestBaseline(testFiles: string[]): Promise<TestBaseline> {
  const contentsByPath = new Map<string, string>();
  for (const testFile of testFiles) {
    contentsByPath.set(testFile, await readFileText(testFile));
  }
  return { contentsByPath };
}

async function detectTestDrift(
  options: RefactorOptions,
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
    if (currentContent === null) {
      modified.push(baselinePath);
      continue;
    }
    if (currentContent !== baselineContent) {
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

async function runTests(options: RefactorOptions): Promise<number> {
  process.stdout.write(`[tests] ${options.testCommand}\n`);
  return runShellCommand(options.testCommand, options.cwd, process.env, options.dryRun);
}

async function runTestsCapture(
  options: RefactorOptions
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

function printDriftDetails(cwd: string, drift: TestDrift): void {
  if (!hasTestDrift(drift)) {
    return;
  }

  const lines = [
    ...drift.modified.map((value) => `  modified: ${path.relative(cwd, value)}`),
    ...drift.removed.map((value) => `  removed: ${path.relative(cwd, value)}`),
    ...drift.added.map((value) => `  added: ${path.relative(cwd, value)}`)
  ];

  process.stderr.write("[warn] test files were changed by AI; restoring baseline\n");
  process.stderr.write(`${lines.join("\n")}\n`);
}

async function processCandidate(
  candidate: CandidateFile,
  options: RefactorOptions,
  baseline: TestBaseline,
  scopeGuard: GitScopeGuard | null
): Promise<boolean> {
  const relPath = path.relative(options.cwd, candidate.filePath) || candidate.filePath;

  if (options.dryRun) {
    const vars = buildTemplateVars(candidate.filePath, options.cwd);
    const prompt = renderPromptTemplate(options.promptTemplate, {
      FILE_PATH: vars.path,
      FILE_RELPATH: vars.relpath,
      FILE_DIR: vars.dir,
      FILE_NAME: vars.name,
      FILE_STEM: vars.stem,
      FILE_EXT: vars.ext,
      WORD_LIMIT: String(options.wordLimit),
      CURRENT_WORD_COUNT: String(candidate.wordCount),
      ATTEMPT: "1",
      MAX_ATTEMPTS: String(options.maxAttempts),
      TEST_CMD: options.testCommand,
      TEST_EXIT_CODE: "",
      TEST_OUTPUT: ""
    });

    process.stdout.write(
      `[dry-run] would refactor ${relPath} (${candidate.wordCount} -> <=${options.wordLimit})\n`
    );

    await runAgentCommand({
      commandTemplate: options.agentCommand || "echo {prompt}",
      cwd: options.cwd,
      filePath: candidate.filePath,
      prompt,
      dryRun: true,
      extraVars: {
        word_count: String(candidate.wordCount),
        word_limit: String(options.wordLimit),
        attempt: "1",
        max_attempts: String(options.maxAttempts)
      }
    });
    return true;
  }

  const initialContent = await safeReadFile(candidate.filePath);
  if (initialContent === null) {
    process.stderr.write(`[fail] target file missing or unreadable: ${relPath}\n`);
    return false;
  }
  let bestKnownGoodContent = initialContent;
  const targetRelPath = normalizeRelPath(path.relative(options.cwd, candidate.filePath));
  const siblingScopeBaseline =
    scopeGuard !== null && options.scopeAllowAdditionalFiles
      ? await captureSiblingScopeBaseline(options, candidate.filePath)
      : null;

  let lastTestExitCode = "";
  let lastTestOutput = "";
  for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
    const beforeContent = await safeReadFile(candidate.filePath);
    if (beforeContent === null) {
      process.stderr.write(`[fail] target file missing or unreadable: ${relPath}\n`);
      await restoreFileIfChanged(candidate.filePath, bestKnownGoodContent);
      return false;
    }
    const beforeCount = deterministicWordCount(beforeContent);
    if (beforeCount <= options.wordLimit) {
      process.stdout.write(`[ok] ${relPath} already <= ${options.wordLimit} words\n`);
      bestKnownGoodContent = beforeContent;
      return true;
    }
    const attemptScopeSnapshot =
      scopeGuard === null ? null : await captureGitChangeSnapshot(scopeGuard);
    if (scopeGuard !== null && attemptScopeSnapshot === null) {
      process.stderr.write(
        "[warn] git scope snapshot failed; rollback will be target-file only for this attempt\n"
      );
    }

    const vars = buildTemplateVars(candidate.filePath, options.cwd);
    const prompt = renderPromptTemplate(options.promptTemplate, {
      FILE_PATH: vars.path,
      FILE_RELPATH: vars.relpath,
      FILE_DIR: vars.dir,
      FILE_NAME: vars.name,
      FILE_STEM: vars.stem,
      FILE_EXT: vars.ext,
      WORD_LIMIT: String(options.wordLimit),
      CURRENT_WORD_COUNT: String(beforeCount),
      ATTEMPT: String(attempt),
      MAX_ATTEMPTS: String(options.maxAttempts),
      TEST_CMD: options.testCommand,
      TEST_EXIT_CODE: lastTestExitCode,
      TEST_OUTPUT: lastTestOutput
    });

    process.stdout.write(
      `[refactor] ${relPath} attempt ${attempt}/${options.maxAttempts} (${beforeCount} words)\n`
    );

    const agentExitCode = await runAgentCommand({
      commandTemplate: options.agentCommand,
      cwd: options.cwd,
      filePath: candidate.filePath,
      prompt,
      dryRun: false,
      extraVars: {
        word_count: String(beforeCount),
        word_limit: String(options.wordLimit),
        attempt: String(attempt),
        max_attempts: String(options.maxAttempts)
      }
    });

    if (agentExitCode !== 0) {
      process.stderr.write(`[warn] AI command failed with exit code ${agentExitCode}\n`);
      lastTestExitCode = `agent-${agentExitCode}`;
      lastTestOutput = "AI command failed before validation checks.";
      await rollbackAttemptChanges(
        scopeGuard,
        attemptScopeSnapshot,
        candidate.filePath,
        beforeContent
      );
      continue;
    }

    if (scopeGuard !== null) {
      const allowedRelPaths = await buildScopeAllowlistForAttempt(scopeGuard, {
        cwd: options.cwd,
        targetFilePath: candidate.filePath,
        extensions: options.extensions,
        allowAdditionalFiles: options.scopeAllowAdditionalFiles,
        maxAdditionalFiles: options.scopeMaxAdditionalFiles
      });
      if (allowedRelPaths === null) {
        process.stderr.write(
          "[warn] git scope check failed; preserving existing behavior for this attempt\n"
        );
      } else {
        const unauthorized = await detectUnauthorizedGitChanges(
          scopeGuard,
          allowedRelPaths
        );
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
          lastTestExitCode = "scope-violation";
          lastTestOutput = ["Unauthorized file changes were reverted:", ...unauthorized].join(
            "\n"
          );
          await rollbackAttemptChanges(
            scopeGuard,
            attemptScopeSnapshot,
            candidate.filePath,
            beforeContent
          );
          continue;
        } else if (siblingScopeBaseline !== null) {
          const lineLossViolation = await detectNonTargetLineLossViolation(
            options,
            allowedRelPaths,
            targetRelPath,
            siblingScopeBaseline
          );
          if (lineLossViolation !== null) {
            process.stderr.write(
              `[warn] scope line-loss violation: non-target files lost ${lineLossViolation.totalLineLoss} line(s) (max ${lineLossViolation.maxAllowed}); restoring\n`
            );
            for (const loss of lineLossViolation.perFileLosses) {
              process.stderr.write(
                `  non-target line loss: ${loss.relPath} (-${loss.lineLoss})\n`
              );
            }
            lastTestExitCode = "scope-line-loss";
            lastTestOutput = [
              `Non-target files exceeded line-loss budget (${lineLossViolation.totalLineLoss} > ${lineLossViolation.maxAllowed}).`,
              ...lineLossViolation.perFileLosses.map(
                (loss) => `${loss.relPath}:-${loss.lineLoss}`
              )
            ].join("\n");
            await rollbackAttemptChanges(
              scopeGuard,
              attemptScopeSnapshot,
              candidate.filePath,
              beforeContent
            );
            continue;
          }
        }
      }
    }

    const afterContent = await safeReadFile(candidate.filePath);
    if (afterContent === null) {
      process.stderr.write(`[warn] target file became unreadable after edit: ${relPath}\n`);
      lastTestExitCode = "unreadable";
      lastTestOutput = "Target file became unreadable after edit.";
      await rollbackAttemptChanges(
        scopeGuard,
        attemptScopeSnapshot,
        candidate.filePath,
        beforeContent
      );
      continue;
    }
    const afterCount = deterministicWordCount(afterContent);
    const fileWasEdited = afterContent !== beforeContent;

    const drift = await detectTestDrift(options, baseline);
    if (hasTestDrift(drift)) {
      printDriftDetails(options.cwd, drift);
      await restoreTestsToBaseline(baseline, drift);
      lastTestExitCode = "test-drift";
      lastTestOutput = "AI modified test files; baseline was restored.";
      await rollbackAttemptChanges(
        scopeGuard,
        attemptScopeSnapshot,
        candidate.filePath,
        beforeContent
      );
      continue;
    }

    if (fileWasEdited) {
      const tests = await runTestsCapture(options);
      if (tests.exitCode !== 0) {
        process.stderr.write(
          `[warn] tests failed after editing ${relPath} (exit ${tests.exitCode})\n`
        );
        lastTestExitCode = String(tests.exitCode);
        lastTestOutput = tests.output;
        await rollbackAttemptChanges(
          scopeGuard,
          attemptScopeSnapshot,
          candidate.filePath,
          beforeContent
        );
        continue;
      }
    } else {
      process.stdout.write(`[info] no edit produced for ${relPath}\n`);
    }

    bestKnownGoodContent = afterContent;

    if (afterCount <= options.wordLimit) {
      process.stdout.write(`[ok] ${relPath} reduced to ${afterCount} words\n`);
      return true;
    }

    process.stdout.write(
      `[retry] ${relPath} is ${afterCount} words (target <= ${options.wordLimit})\n`
    );
  }

  process.stderr.write(
    `[fail] ${relPath} still exceeds ${options.wordLimit} words after ${options.maxAttempts} attempts\n`
  );
  await restoreFileIfChanged(candidate.filePath, bestKnownGoodContent);
  return false;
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

  const candidates: CandidateFile[] = [];
  for (const filePath of discovery.runnableFiles) {
    const wordCount = await countWordsInFile(filePath);
    if (wordCount > options.wordLimit) {
      candidates.push({ filePath, wordCount });
    }
  }

  if (candidates.length === 0) {
    process.stdout.write(
      `[done] no files exceed WORD_LIMIT=${options.wordLimit} across ${discovery.runnableFiles.length} production file(s)\n`
    );
    return;
  }

  process.stdout.write(
    `[info] ${candidates.length} file(s) exceed WORD_LIMIT=${options.wordLimit}\n`
  );
  process.stdout.write(
    `[info] enforcing unchanged tests for ${baseline.contentsByPath.size} discovered test file(s)\n`
  );

  const failedFiles: string[] = [];
  for (const candidate of candidates) {
    const ok = await processCandidate(candidate, options, baseline, scopeGuard);
    if (!ok) {
      failedFiles.push(candidate.filePath);
      continue;
    }

    if (scopeGuard !== null) {
      const advanced = await advanceGitScopeGuardBaseline(scopeGuard);
      if (!advanced) {
        process.stderr.write(
          "[warn] failed to advance git scope baseline; disabling scope guard for remaining files\n"
        );
        scopeGuard = null;
      }
    }
  }

  const finalDrift = await detectTestDrift(options, baseline);
  if (hasTestDrift(finalDrift)) {
    printDriftDetails(options.cwd, finalDrift);
    await restoreTestsToBaseline(baseline, finalDrift);
    process.stderr.write("[warn] test drift detected at end of run and restored\n");
    process.exitCode = 1;
  }

  if (failedFiles.length > 0) {
    process.stderr.write(`[done] failed files: ${failedFiles.length}\n`);
    for (const failedFile of failedFiles) {
      process.stderr.write(`  - ${path.relative(options.cwd, failedFile)}\n`);
    }
    process.exitCode = 1;
    return;
  }

  process.stdout.write(`[done] all oversized files processed successfully\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[fatal] ${message}\n`);
  process.exit(1);
});
