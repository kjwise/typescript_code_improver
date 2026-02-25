/**
 * Intent: Guard per-attempt edit scope in the word-limit refactor loop.
 * Purpose: Validates that candidate edits stay within allowed paths and optional non-target line-loss budgets, returning structured violation feedback.
 * Mappings: (`ValidateScopeChangesInput`) -> `Promise<ScopeValidationResult>` via `validateScopeChanges`; key deps: `buildScopeAllowlistForAttempt`, `detectUnauthorizedGitChanges`, and `detectNonTargetLineLossViolation`.
 * Side effects: Inspects git-backed change state through `GitScopeGuard` helpers and writes scope/restore warnings to `process.stderr`.
 */
import {
  buildScopeAllowlistForAttempt,
  detectUnauthorizedGitChanges,
  GitScopeGuard
} from "./shared";
import { detectNonTargetLineLossViolation } from "./refactorWordLimitFileState";
import { RefactorOptions } from "./refactorWordLimitTypes";

interface ScopeViolationFeedback {
  exitCode: string;
  output: string;
}

interface ValidateScopeChangesInput {
  scopeGuard: GitScopeGuard;
  options: RefactorOptions;
  targetFilePath: string;
  relPath: string;
  targetRelPath: string;
  siblingScopeBaseline: Map<string, string | null> | null;
}

export interface ScopeValidationResult {
  allowedRelPaths: string[] | null;
  violation: ScopeViolationFeedback | null;
}

export async function validateScopeChanges(
  input: ValidateScopeChangesInput
): Promise<ScopeValidationResult> {
  const allowedRelPaths = await buildScopeAllowlistForAttempt(input.scopeGuard, {
    cwd: input.options.cwd,
    targetFilePath: input.targetFilePath,
    extensions: input.options.extensions,
    allowAdditionalFiles: input.options.scopeAllowAdditionalFiles,
    maxAdditionalFiles: input.options.scopeMaxAdditionalFiles
  });
  if (allowedRelPaths === null) {
    process.stderr.write(
      "[warn] git scope check failed; preserving existing behavior for this attempt\n"
    );
    return { allowedRelPaths: null, violation: null };
  }

  const unauthorized = await detectUnauthorizedGitChanges(input.scopeGuard, allowedRelPaths);
  if (unauthorized === null) {
    process.stderr.write(
      "[warn] git scope check failed; preserving existing behavior for this attempt\n"
    );
    return { allowedRelPaths, violation: null };
  }

  if (unauthorized.length > 0) {
    process.stderr.write(
      `[warn] scope violation: AI changed files outside target (${input.relPath}); restoring\n`
    );
    for (const unauthorizedPath of unauthorized) {
      process.stderr.write(`  unauthorized: ${unauthorizedPath}\n`);
    }
    return {
      allowedRelPaths,
      violation: {
        exitCode: "scope-violation",
        output: ["Unauthorized file changes were reverted:", ...unauthorized].join("\n")
      }
    };
  }

  if (input.siblingScopeBaseline === null) {
    return { allowedRelPaths, violation: null };
  }

  const lineLossViolation = await detectNonTargetLineLossViolation(
    input.options,
    allowedRelPaths,
    input.targetRelPath,
    input.siblingScopeBaseline
  );
  if (lineLossViolation === null) {
    return { allowedRelPaths, violation: null };
  }

  process.stderr.write(
    `[warn] scope line-loss violation: non-target files lost ${lineLossViolation.totalLineLoss} line(s) (max ${lineLossViolation.maxAllowed}); restoring\n`
  );
  for (const loss of lineLossViolation.perFileLosses) {
    process.stderr.write(`  non-target line loss: ${loss.relPath} (-${loss.lineLoss})\n`);
  }
  return {
    allowedRelPaths,
    violation: {
      exitCode: "scope-line-loss",
      output: [
        `Non-target files exceeded line-loss budget (${lineLossViolation.totalLineLoss} > ${lineLossViolation.maxAllowed}).`,
        ...lineLossViolation.perFileLosses.map((loss) => `${loss.relPath}:-${loss.lineLoss}`)
      ].join("\n")
    }
  };
}
