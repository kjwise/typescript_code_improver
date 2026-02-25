/**
 * Intent: Safely auto-commit a successful per-file word-limit refactor attempt.
 * Purpose: Validates changed paths against allowed scope, commits in-scope edits, and rolls back the attempt when commit safety checks fail.
 * Mappings: (`AutoCommitAttemptInput`) -> `Promise<boolean>` via `maybeAutoCommitAttempt`; key deps: `detectGitChangesSinceSnapshot`, `commitGitPaths`, and `rollbackAttemptChanges`.
 * Side effects: Inspects git state, may create a git commit, may restore file/git state on failure, and writes status/warning logs to stdout/stderr.
 */
import {
  commitGitPaths,
  detectGitChangesSinceSnapshot,
  GitScopeGuard
} from "./shared";
import {
  normalizeRelPath,
  rollbackAttemptChanges
} from "./refactorWordLimitFileState";
import { RefactorOptions } from "./refactorWordLimitTypes";

interface AutoCommitAttemptInput {
  options: RefactorOptions;
  scopeGuard: GitScopeGuard | null;
  attemptScopeSnapshot: Set<string> | null;
  targetFilePath: string;
  beforeContent: string;
  relPath: string;
  beforeCount: number;
  afterCount: number;
  allowedRelPaths: string[] | null;
  targetRelPath: string;
  fileWasEdited: boolean;
}

export async function maybeAutoCommitAttempt(
  input: AutoCommitAttemptInput
): Promise<boolean> {
  if (!input.options.autoCommitPerFile || !input.fileWasEdited) {
    return true;
  }

  if (input.scopeGuard === null || input.attemptScopeSnapshot === null) {
    process.stderr.write(
      `[warn] auto-commit requires git snapshot data; restoring ${input.relPath}\n`
    );
    await rollbackAttemptChanges(
      input.scopeGuard,
      input.attemptScopeSnapshot,
      input.targetFilePath,
      input.beforeContent
    );
    return false;
  }

  const changedSinceSnapshot = await detectGitChangesSinceSnapshot(
    input.scopeGuard,
    input.attemptScopeSnapshot
  );
  if (changedSinceSnapshot === null) {
    process.stderr.write(
      `[warn] auto-commit failed to detect changed paths; restoring ${input.relPath}\n`
    );
    await rollbackAttemptChanges(
      input.scopeGuard,
      input.attemptScopeSnapshot,
      input.targetFilePath,
      input.beforeContent
    );
    return false;
  }

  const allowedSet = new Set(
    (input.allowedRelPaths ?? [input.targetRelPath]).map((value) => normalizeRelPath(value))
  );
  const commitPaths = changedSinceSnapshot
    .map((value) => normalizeRelPath(value))
    .filter((value) => allowedSet.has(value));
  const unexpectedChangedPaths = changedSinceSnapshot.filter(
    (value) => !allowedSet.has(normalizeRelPath(value))
  );

  if (unexpectedChangedPaths.length > 0) {
    process.stderr.write(`[warn] auto-commit saw out-of-scope paths; restoring ${input.relPath}\n`);
    for (const unexpectedPath of unexpectedChangedPaths) {
      process.stderr.write(`  unexpected: ${unexpectedPath}\n`);
    }
    await rollbackAttemptChanges(
      input.scopeGuard,
      input.attemptScopeSnapshot,
      input.targetFilePath,
      input.beforeContent
    );
    return false;
  }

  if (commitPaths.length === 0) {
    process.stderr.write(
      `[warn] auto-commit found no stageable paths for ${input.relPath}; restoring attempt\n`
    );
    await rollbackAttemptChanges(
      input.scopeGuard,
      input.attemptScopeSnapshot,
      input.targetFilePath,
      input.beforeContent
    );
    return false;
  }

  const commitMessage = `refactor(word-limit): ${input.relPath} ${input.beforeCount}->${input.afterCount}`;
  const commitResult = await commitGitPaths(input.options.cwd, commitPaths, commitMessage);
  if (commitResult.exitCode !== 0) {
    process.stderr.write(`[warn] auto-commit failed for ${input.relPath}; restoring attempt\n`);
    if (commitResult.stdout.trim()) {
      process.stderr.write(`${commitResult.stdout.trim()}\n`);
    }
    if (commitResult.stderr.trim()) {
      process.stderr.write(`${commitResult.stderr.trim()}\n`);
    }
    await rollbackAttemptChanges(
      input.scopeGuard,
      input.attemptScopeSnapshot,
      input.targetFilePath,
      input.beforeContent
    );
    return false;
  }

  process.stdout.write(`[commit] ${commitMessage}\n`);
  return true;
}
