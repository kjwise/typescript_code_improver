import path from "node:path";
import { discoverFilesWithReport } from "../discover";
import { buildTemplateVars } from "../template";
import {
  advanceGitScopeGuardBaseline,
  createGitScopeGuard,
  detectUnauthorizedGitChanges,
  GitScopeGuard,
  renderPromptTemplate,
  restoreUnauthorizedGitChanges,
  runAgentCommand,
  runShellCommandCapture
} from "./shared";
import {
  createTestBaseline,
  readOrNull,
  restoreChangedTests,
  restoreIfChanged,
  toRelPath
} from "./intentHeadersGatedFileState";
import { validateIntentHeader } from "./intentHeadersGatedHeaderValidation";
import {
  IntentHeadersGatedOptions,
  loadIntentHeadersGatedOptions
} from "./intentHeadersGatedOptions";

async function runTests(
  options: IntentHeadersGatedOptions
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
  const options = await loadIntentHeadersGatedOptions(process.env);

  if (!options.dryRun && !options.agentCommand) {
    throw new Error("AI_AGENT_CMD is required. Example: AI_AGENT_CMD='codex exec {prompt}'");
  }

  const discovery = await discoverFilesWithReport({
    cwd: options.cwd,
    targets: options.targets,
    extensions: options.extensions,
    ignoreNames: options.ignoreNames,
    excludeTests: true
  });

  if (discovery.runnableFiles.length === 0) {
    process.stderr.write("[warn] No production files found.\n");
    process.exitCode = 1;
    return;
  }

  const baseline = await createTestBaseline(discovery.skippedTestFiles);
  let scopeGuard: GitScopeGuard | null = options.enforceScope
    ? await createGitScopeGuard(options.cwd)
    : null;

  if (options.enforceScope && scopeGuard === null) {
    process.stderr.write("[warn] scope requested but git baseline unavailable\n");
  }
  if (scopeGuard !== null) {
    process.stdout.write("[info] git scope guard enabled\n");
  }

  if (!options.dryRun && options.baselineTests) {
    const baselineTests = await runTests(options);
    if (baselineTests.exitCode !== 0) {
      process.stderr.write(`[fatal] baseline tests failed (exit ${baselineTests.exitCode})\n`);
      process.exit(1);
    }
  }

  process.stdout.write(`[info] processing ${discovery.runnableFiles.length} files\n`);

  const files = discovery.runnableFiles.slice().sort((a, b) => a.localeCompare(b));
  const failedFiles: string[] = [];

  for (let index = 0; index < files.length; index += 1) {
    const filePath = files[index];
    const relPath = path.relative(options.cwd, filePath) || filePath;
    process.stdout.write(`[${index + 1}/${files.length}] ${relPath}\n`);

    const initialContent = await readOrNull(filePath);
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
      const before = await readOrNull(filePath);
      if (before === null) {
        process.stderr.write(`[fail] file missing or unreadable: ${relPath}\n`);
        await restoreIfChanged(filePath, lastKnownGoodContent);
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
        lastTestOutput = "agent-failed";
        await restoreIfChanged(filePath, before);
        continue;
      }

      if (!options.dryRun && scopeGuard !== null) {
        const unauthorized = await detectUnauthorizedGitChanges(scopeGuard, [
          toRelPath(options.cwd, filePath)
        ]);

        if (unauthorized === null) {
          process.stderr.write("[warn] git scope check failed\n");
        } else if (unauthorized.length > 0) {
          process.stderr.write(
            `[warn] scope violation: AI changed files outside target (${relPath}); restoring\n`
          );
          for (const unauthorizedPath of unauthorized) {
            process.stderr.write(`  unauthorized: ${unauthorizedPath}\n`);
          }
          await restoreUnauthorizedGitChanges(scopeGuard, unauthorized);
          await restoreIfChanged(filePath, before);
          lastTestExitCode = "scope-violation";
          lastTestOutput = ["Unauthorized file changes were reverted:", ...unauthorized].join(
            "\n"
          );
          continue;
        }
      }

      if (await restoreChangedTests(options, baseline)) {
        await restoreIfChanged(filePath, before);
        lastTestExitCode = "test-drift";
        lastTestOutput = "test-drift";
        continue;
      }

      const after = await readOrNull(filePath);
      if (after === null) {
        process.stderr.write(`[warn] target file became unreadable after edit: ${relPath}\n`);
        await restoreIfChanged(filePath, before);
        lastTestExitCode = "unreadable";
        lastTestOutput = "unreadable";
        continue;
      }

      if (!options.dryRun) {
        const issues = validateIntentHeader(after);
        if (issues.length > 0) {
          lastTestExitCode = "header-invalid";
          lastTestOutput = issues.join("\n");
          process.stderr.write(`[warn] header validation failed for ${relPath}; retrying\n`);
          await restoreIfChanged(filePath, before);
          continue;
        }
      }

      if (after === before) {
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
      await restoreIfChanged(filePath, before);
    }

    if (await restoreChangedTests(options, baseline)) {
      await restoreIfChanged(filePath, lastKnownGoodContent);
      succeeded = false;
    }

    if (succeeded && scopeGuard !== null) {
      const advanced = await advanceGitScopeGuardBaseline(scopeGuard);
      if (!advanced) {
        process.stderr.write("[warn] failed to advance scope baseline; disabling scope\n");
        scopeGuard = null;
      }
    }

    if (!succeeded) {
      await restoreIfChanged(filePath, lastKnownGoodContent);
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
