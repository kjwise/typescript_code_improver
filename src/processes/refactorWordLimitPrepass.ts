/*
 * Intent: Guard the refactor loop with a safe dead-code prepass that must prove clean before continuing.
 * Purpose: runPreRefactorDeadCodePass applies runSafeDeadCodePrepass edits, validates them, and either keeps or rolls them back.
 * Mappings: (RefactorOptions, runnableFiles, GitScopeGuard|null) -> PrepassResult using runSafeDeadCodePrepass, runShellCommandCapture, commitGitPaths.
 * Side effects: writes progress/fatal logs to stdout/stderr, runs options.testCommand, edits/restores tracked files, and may create a git commit.
 */
import {
  restoreOriginalContents,
  runSafeDeadCodePrepass
} from "./refactorWordLimitDeadCode";
import { RefactorOptions } from "./refactorWordLimitTypes";
import {
  advanceGitScopeGuardBaseline,
  commitGitPaths,
  GitScopeGuard,
  restoreUnauthorizedGitChanges,
  runShellCommandCapture
} from "./shared";

interface PrepassResult {
  shouldContinue: boolean;
  scopeGuard: GitScopeGuard | null;
}

async function runValidationGate(options: RefactorOptions): Promise<number> {
  process.stdout.write(`[validate] ${options.testCommand}\n`);
  const result = await runShellCommandCapture(
    options.testCommand,
    options.cwd,
    process.env,
    options.dryRun,
    options.testOutputLimitChars
  );
  return result.exitCode;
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

function failPrepassAndStop(): PrepassResult {
  process.exitCode = 1;
  return { shouldContinue: false, scopeGuard: null };
}

export async function runPreRefactorDeadCodePass(
  options: RefactorOptions,
  runnableFiles: string[],
  scopeGuard: GitScopeGuard | null
): Promise<PrepassResult> {
  if (options.preRefactorDeadCodeMode !== "safe") {
    return { shouldContinue: true, scopeGuard };
  }

  if (options.dryRun) {
    process.stdout.write("[prepass] skipping safe dead-code cleanup in dry-run mode\n");
    return { shouldContinue: true, scopeGuard };
  }

  process.stdout.write("[prepass] running safe dead-code cleanup\n");
  const prepass = await runSafeDeadCodePrepass(options.cwd, runnableFiles);
  if (prepass.changedRelPaths.length === 0) {
    process.stdout.write("[prepass] no safe dead code detected in selected targets\n");
    return { shouldContinue: true, scopeGuard };
  }

  process.stdout.write(
    `[prepass] applied ${prepass.appliedEditCount} dead-code edit(s) across ${prepass.changedRelPaths.length} file(s)\n`
  );
  if (prepass.skippedDiagnostics > 0) {
    process.stdout.write(
      `[prepass] skipped ${prepass.skippedDiagnostics} unsupported unused-symbol diagnostic(s)\n`
    );
  }

  const validationExitCode = await runValidationGate(options);
  if (validationExitCode !== 0) {
    process.stderr.write(
      `[fatal] prepass validation failed (exit ${validationExitCode}); restoring prepass edits\n`
    );
    await rollbackPrepassChanges(
      scopeGuard,
      prepass.changedRelPaths,
      prepass.originalContentsByPath
    );
    return failPrepassAndStop();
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
    return failPrepassAndStop();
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
      return failPrepassAndStop();
    }
    process.stdout.write(`[commit] ${commitMessage}\n`);
  }

  let nextScopeGuard = scopeGuard;
  if (nextScopeGuard !== null) {
    const advanced = await advanceGitScopeGuardBaseline(nextScopeGuard);
    if (!advanced) {
      process.stderr.write(
        "[warn] failed to advance git scope baseline after prepass; disabling scope guard\n"
      );
      nextScopeGuard = null;
    }
  }

  return { shouldContinue: true, scopeGuard: nextScopeGuard };
}
