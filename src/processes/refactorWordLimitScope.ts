/**
 * Intent: Centralize git scope-guard setup for per-file refactor attempts.
 * Purpose: Build and validate a GitScopeGuard from RefactorOptions, including clean-tree checks for auto-commit mode.
 * Mappings: initializeScopeGuard(options: RefactorOptions) -> Promise<GitScopeGuard | null>; depends on createGitScopeGuard and GitScopeGuard.
 * Side effects: Reads git baseline state via createGitScopeGuard(options.cwd), writes info/warn logs to process.stdout/process.stderr, and throws on invalid auto-commit state.
 */
import { RefactorOptions } from "./refactorWordLimitTypes";
import { createGitScopeGuard, GitScopeGuard } from "./shared";

function summarizeBaselineChanges(scopeGuard: GitScopeGuard): string {
  const sample = Array.from(scopeGuard.baselineChangedPaths)
    .sort((left, right) => left.localeCompare(right))
    .slice(0, 10);
  return sample.length > 0
    ? `${scopeGuard.baselineChangedPaths.size} changed path(s), first: ${sample.join(", ")}`
    : `${scopeGuard.baselineChangedPaths.size} changed path(s)`;
}

export async function initializeScopeGuard(
  options: RefactorOptions
): Promise<GitScopeGuard | null> {
  const shouldCreateGuard = options.enforceScope || options.autoCommitPerFile;
  const scopeGuard = shouldCreateGuard ? await createGitScopeGuard(options.cwd) : null;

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
      throw new Error(
        `AUTO_COMMIT_PER_FILE=1 requires a clean working tree; found ${summarizeBaselineChanges(scopeGuard)}`
      );
    }
  }

  if (scopeGuard !== null) {
    process.stdout.write("[info] git scope guard enabled (new changes limited per attempt)\n");
  }
  if (options.autoCommitPerFile) {
    process.stdout.write("[info] per-file auto-commit enabled\n");
  }

  return scopeGuard;
}
