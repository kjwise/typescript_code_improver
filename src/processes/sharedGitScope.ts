/**
 * Intent: Keep iterative per-file runs scoped to authorized Git paths.
 * Purpose: Capture baseline/current Git change sets and provide helpers to detect, restore, snapshot, and commit scoped changes.
 * Mappings: `cwd` + Git porcelain output -> normalized `Set<string>`/`string[]` path scopes via `normalizeRelPath`; attempt options -> scoped allowlist using `isLikelyTestRelPath`.
 * Mappings: Key deps are `runCommandCapture` (through `runGitCommandSilent`), `node:path`, and `./sharedPathFilters`.
 * Side effects: Executes `git` subcommands (`status`, `restore`, `clean`, `add`, `commit`) that read and may modify the repository worktree/index.
 */
import path from "node:path";
import { isLikelyTestRelPath, normalizeRelPath } from "./sharedPathFilters";
import { runCommandCapture } from "./sharedProcessExecution";

interface SilentCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function runGitCommandSilent(
  cwd: string,
  args: string[]
): Promise<SilentCommandResult> {
  return runCommandCapture("git", { cwd, args });
}

export interface GitCommitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function captureGitChangedPaths(cwd: string): Promise<Set<string> | null> {
  const result = await runGitCommandSilent(cwd, [
    "-c",
    "core.quotepath=false",
    "status",
    "--porcelain",
    "--untracked-files=all"
  ]);
  if (result.exitCode !== 0) {
    return null;
  }

  const changed = new Set<string>();
  for (const line of result.stdout.split(/\r?\n/)) {
    const entry = line.trimEnd().slice(3);
    if (!entry) {
      continue;
    }
    const [fromPath, toPath] = entry.split(" -> ");
    changed.add(normalizeRelPath(fromPath || entry));
    if (toPath) {
      changed.add(normalizeRelPath(toPath));
    }
  }

  return changed;
}

function sortedSetDiff(values: Set<string>, excluded: Set<string>): string[] {
  return Array.from(values)
    .filter((value) => !excluded.has(value))
    .sort((a, b) => a.localeCompare(b));
}

export interface GitScopeGuard {
  cwd: string;
  baselineChangedPaths: Set<string>;
}

export type GitChangeSnapshot = Set<string>;

export interface ScopeAllowlistOptions {
  cwd: string;
  targetFilePath: string;
  extensions: string[];
  allowAdditionalFiles: boolean;
  maxAdditionalFiles: number;
}

export async function createGitScopeGuard(
  cwd: string
): Promise<GitScopeGuard | null> {
  const gitRootResult = await runGitCommandSilent(cwd, ["rev-parse", "--show-toplevel"]);
  if (gitRootResult.exitCode !== 0) {
    return null;
  }
  const gitRoot = gitRootResult.stdout.trim();
  if (!gitRoot) {
    return null;
  }

  const baselineChangedPaths = await captureGitChangedPaths(gitRoot);
  if (baselineChangedPaths === null) {
    return null;
  }

  return { cwd: gitRoot, baselineChangedPaths };
}

export async function detectUnauthorizedGitChanges(
  guard: GitScopeGuard,
  allowedRelPaths: string[]
): Promise<string[] | null> {
  const currentChangedPaths = await captureGitChangedPaths(guard.cwd);
  if (currentChangedPaths === null) {
    return null;
  }

  const ignored = new Set(guard.baselineChangedPaths);
  for (const allowedPath of allowedRelPaths) {
    ignored.add(normalizeRelPath(allowedPath));
  }
  return sortedSetDiff(currentChangedPaths, ignored);
}

export async function captureGitChangeSnapshot(
  guard: GitScopeGuard
): Promise<GitChangeSnapshot | null> {
  const currentChangedPaths = await captureGitChangedPaths(guard.cwd);
  if (currentChangedPaths === null) {
    return null;
  }
  return currentChangedPaths;
}

export async function detectGitChangesSinceSnapshot(
  guard: GitScopeGuard,
  snapshot: GitChangeSnapshot
): Promise<string[] | null> {
  const currentChangedPaths = await captureGitChangedPaths(guard.cwd);
  if (currentChangedPaths === null) {
    return null;
  }
  return sortedSetDiff(currentChangedPaths, snapshot);
}

export async function buildScopeAllowlistForAttempt(
  guard: GitScopeGuard,
  options: ScopeAllowlistOptions
): Promise<string[] | null> {
  const targetRelPath = normalizeRelPath(
    path.relative(options.cwd, options.targetFilePath) ||
      path.basename(options.targetFilePath)
  );
  const allowed = new Set<string>([targetRelPath]);

  if (!options.allowAdditionalFiles || options.maxAdditionalFiles <= 0) {
    return Array.from(allowed);
  }

  const currentChangedPaths = await captureGitChangedPaths(guard.cwd);
  if (currentChangedPaths === null) {
    return null;
  }

  const allowedExtensions = new Set(options.extensions.map((ext) => ext.toLowerCase()));
  const targetDir = path.posix.dirname(targetRelPath);
  const additionalCandidates = Array.from(currentChangedPaths)
    .filter((changedPath) => !guard.baselineChangedPaths.has(changedPath))
    .filter((changedPath) => changedPath !== targetRelPath)
    .filter((changedPath) => path.posix.dirname(changedPath) === targetDir)
    .filter((changedPath) => !isLikelyTestRelPath(changedPath))
    .filter((changedPath) =>
      allowedExtensions.size === 0
        ? true
        : allowedExtensions.has(path.posix.extname(changedPath).toLowerCase())
    )
    .sort((a, b) => a.localeCompare(b))
    .slice(0, options.maxAdditionalFiles);

  for (const relPath of additionalCandidates) {
    allowed.add(relPath);
  }

  return Array.from(allowed);
}

export async function restoreUnauthorizedGitChanges(
  guard: GitScopeGuard,
  unauthorizedRelPaths: string[]
): Promise<void> {
  if (unauthorizedRelPaths.length === 0) {
    return;
  }

  await runGitCommandSilent(guard.cwd, [
    "restore",
    "--worktree",
    "--staged",
    "--",
    ...unauthorizedRelPaths
  ]);
  await runGitCommandSilent(guard.cwd, ["clean", "-f", "--", ...unauthorizedRelPaths]);
}

export async function restoreGitChangesSinceSnapshot(
  guard: GitScopeGuard,
  snapshot: GitChangeSnapshot
): Promise<string[] | null> {
  const changedSinceSnapshot = await detectGitChangesSinceSnapshot(guard, snapshot);
  if (changedSinceSnapshot === null) {
    return null;
  }
  if (changedSinceSnapshot.length === 0) {
    return changedSinceSnapshot;
  }
  await restoreUnauthorizedGitChanges(guard, changedSinceSnapshot);
  return changedSinceSnapshot;
}

export async function advanceGitScopeGuardBaseline(
  guard: GitScopeGuard
): Promise<boolean> {
  const currentChangedPaths = await captureGitChangedPaths(guard.cwd);
  if (currentChangedPaths === null) {
    return false;
  }
  guard.baselineChangedPaths = currentChangedPaths;
  return true;
}

export async function commitGitPaths(
  cwd: string,
  relPaths: string[],
  message: string
): Promise<GitCommitResult> {
  const paths = Array.from(new Set(relPaths.map((value) => normalizeRelPath(value))))
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
  if (paths.length === 0) {
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  const addResult = await runGitCommandSilent(cwd, ["add", "--", ...paths]);
  if (addResult.exitCode !== 0) {
    return addResult;
  }

  return runGitCommandSilent(cwd, ["commit", "-m", message, "--", ...paths]);
}
