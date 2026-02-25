/**
 * Intent: Run a bounded AI refactor loop that shrinks oversized production files safely.
 * Purpose: Finds non-test files over `WORD_LIMIT` and retries `runAgentCommand` edits until each file passes tests or reaches `REF_MAX_ATTEMPTS`.
 * Mappings: `process.env` + `discoverFilesWithReport(...)` results -> updated source files + `process.exitCode`; key deps: `discoverFilesWithReport`, `buildTemplateVars`, `runAgentCommand`, and git scope helpers in `./shared`.
 * Side effects: Changes process cwd, reads/writes repo files, runs shell/test commands, invokes an AI command, and logs to stdout/stderr.
 */
import path from "node:path";
import { discoverFilesWithReport } from "../discover";
import { processCandidate } from "./refactorWordLimitCandidate";
import {
  restoreOriginalContents,
  runSafeDeadCodePrepass
} from "./refactorWordLimitDeadCode";
import { loadOptions } from "./refactorWordLimitOptions";
import {
  createTestBaseline,
  detectTestDrift,
  hasTestDrift,
  printDriftDetails,
  restoreTestsToBaseline
} from "./refactorWordLimitTestState";
import { CandidateFile } from "./refactorWordLimitTypes";
import {
  advanceGitScopeGuardBaseline,
  commitGitPaths,
  countWordsInFile,
  createGitScopeGuard,
  GitScopeGuard,
  restoreUnauthorizedGitChanges,
  runShellCommandCapture
} from "./shared";

async function runValidationGate(
  options: Awaited<ReturnType<typeof loadOptions>>
): Promise<{ exitCode: number; output: string }> {
  process.stdout.write(`[validate] ${options.testCommand}\n`);
  const result = await runShellCommandCapture(
    options.testCommand,
    options.cwd,
    process.env,
    options.dryRun,
    options.testOutputLimitChars
  );
  return { exitCode: result.exitCode, output: result.combined };
}

async function rollbackPrepassChanges(
  scopeGuard: GitScopeGuard | null,
  changedRelPaths: string[],
  originalContentsByPath: Map<string, string>
): Promise<void> {
  await restoreOriginalContents(originalContentsByPath);
  if (scopeGuard !== null && changedRelPaths.length > 0) {
    await restoreUnauthorizedGitChanges(scopeGuard, changedRelPaths);
  }
}

async function main(): Promise<void> {
  const options = await loadOptions(process.env);

  if (!options.dryRun && !options.agentCommand) {
    throw new Error(
      "AI_AGENT_CMD is required. Example: AI_AGENT_CMD='codex exec {prompt}'"
    );
  }
  if (options.autoCommitPerFile && !options.enforceScope) {
    throw new Error("AUTO_COMMIT_PER_FILE=1 requires ENFORCE_SCOPE=1");
  }

  const discovery = await discoverFilesWithReport({
    cwd: options.cwd,
    targets: options.targets,
    extensions: options.extensions,
    ignoreNames: options.ignoreNames,
    excludeTests: true
  });

  let scopeGuard: GitScopeGuard | null = options.enforceScope || options.autoCommitPerFile
    ? await createGitScopeGuard(options.cwd)
    : null;
  if (options.enforceScope && scopeGuard === null) {
    process.stderr.write(
      "[warn] scope enforcement requested but git baseline is unavailable; proceeding without git scope guard\n"
    );
  }
  if (options.autoCommitPerFile) {
    if (scopeGuard === null) {
      throw new Error("AUTO_COMMIT_PER_FILE=1 requires running inside a git repository");
    }
    if (scopeGuard.baselineChangedPaths.size > 0) {
      const sample = Array.from(scopeGuard.baselineChangedPaths)
        .sort((a, b) => a.localeCompare(b))
        .slice(0, 10);
      const summary =
        sample.length > 0
          ? `${scopeGuard.baselineChangedPaths.size} changed path(s), first: ${sample.join(", ")}`
          : `${scopeGuard.baselineChangedPaths.size} changed path(s)`;
      throw new Error(
        `AUTO_COMMIT_PER_FILE=1 requires a clean working tree; found ${summary}`
      );
    }
  }
  if (scopeGuard !== null) {
    process.stdout.write("[info] git scope guard enabled (new changes limited per attempt)\n");
  }
  if (options.autoCommitPerFile) {
    process.stdout.write("[info] per-file auto-commit enabled\n");
  }

  if (options.preRefactorDeadCodeMode === "safe") {
    if (options.dryRun) {
      process.stdout.write("[prepass] skipping safe dead-code cleanup in dry-run mode\n");
    } else {
      process.stdout.write("[prepass] running safe dead-code cleanup\n");
      const prepass = await runSafeDeadCodePrepass(options.cwd, discovery.runnableFiles);
      if (prepass.changedRelPaths.length > 0) {
        process.stdout.write(
          `[prepass] applied ${prepass.appliedEditCount} dead-code edit(s) across ${prepass.changedRelPaths.length} file(s)\n`
        );
        if (prepass.skippedDiagnostics > 0) {
          process.stdout.write(
            `[prepass] skipped ${prepass.skippedDiagnostics} unsupported unused-symbol diagnostic(s)\n`
          );
        }

        const validation = await runValidationGate(options);
        if (validation.exitCode !== 0) {
          process.stderr.write(
            `[fatal] prepass validation failed (exit ${validation.exitCode}); restoring prepass edits\n`
          );
          await rollbackPrepassChanges(
            scopeGuard,
            prepass.changedRelPaths,
            prepass.originalContentsByPath
          );
          process.exitCode = 1;
          return;
        }

        if (prepass.previewChangedRelPaths.length > 0) {
          process.stderr.write(
            `[fatal] prepass idempotence failed: second pass would still edit ${prepass.previewChangedRelPaths.length} file(s)\n`
          );
          await rollbackPrepassChanges(
            scopeGuard,
            prepass.changedRelPaths,
            prepass.originalContentsByPath
          );
          process.exitCode = 1;
          return;
        }

        if (options.autoCommitPerFile) {
          const commitMessage = "refactor(dead-code-safe): prepass";
          const commitResult = await commitGitPaths(
            options.cwd,
            prepass.changedRelPaths,
            commitMessage
          );
          if (commitResult.exitCode !== 0) {
            process.stderr.write("[fatal] prepass auto-commit failed; restoring prepass edits\n");
            if (commitResult.stdout.trim()) {
              process.stderr.write(`${commitResult.stdout.trim()}\n`);
            }
            if (commitResult.stderr.trim()) {
              process.stderr.write(`${commitResult.stderr.trim()}\n`);
            }
            await rollbackPrepassChanges(
              scopeGuard,
              prepass.changedRelPaths,
              prepass.originalContentsByPath
            );
            process.exitCode = 1;
            return;
          }
          process.stdout.write(`[commit] ${commitMessage}\n`);
        }

        if (scopeGuard !== null) {
          const advanced = await advanceGitScopeGuardBaseline(scopeGuard);
          if (!advanced) {
            process.stderr.write(
              "[warn] failed to advance git scope baseline after prepass; disabling scope guard\n"
            );
            scopeGuard = null;
          }
        }
      } else {
        process.stdout.write("[prepass] no safe dead code detected in selected targets\n");
      }
    }
  }

  const baseline = await createTestBaseline(discovery.skippedTestFiles);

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
