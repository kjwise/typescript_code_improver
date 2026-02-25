/**
 * Intent: Centralize helper utilities for the increase-coverage attempt loop.
 * Purpose: Format coverage values/feedback, build prompt variables, and rollback failed attempts.
 * Mappings: CoveragePromptInput + IncreaseCoverageOptions -> prompt vars/strings via buildTemplateVars and renderPromptTemplate.
 * Mappings: (GitScopeGuard, GitChangeSnapshot) -> rollback success boolean via restoreGitChangesSinceSnapshot.
 * Side effects: rollbackAttempt may restore git working tree changes; other exports are pure value-formatting/mapping helpers.
 */
import { buildTemplateVars } from "../template";
import {
  GitChangeSnapshot,
  GitScopeGuard,
  renderPromptTemplate,
  restoreGitChangesSinceSnapshot
} from "./shared";
import { IncreaseCoverageOptions } from "./increaseCoverageTypes";

interface CoveragePromptInput {
  filePath: string;
  cwd: string;
  options: IncreaseCoverageOptions;
  attempt: number | string;
  currentCoverage: number;
  coverageExitCode: string;
  coverageOutput: string;
}

export function formatPct(value: number): string {
  return value.toFixed(2);
}

export function toFeedbackSummary(
  previousCoverage: number,
  nextCoverage: number,
  minDelta: number
): string {
  return [
    `Previous lines coverage: ${formatPct(previousCoverage)}%`,
    `Current lines coverage: ${formatPct(nextCoverage)}%`,
    `Required minimum increase: ${formatPct(minDelta)}%`
  ].join("\n");
}

export function buildCoveragePrompt(input: CoveragePromptInput): string {
  const vars = buildTemplateVars(input.filePath, input.cwd);
  return renderPromptTemplate(input.options.promptTemplate, {
    FILE_PATH: vars.path,
    FILE_RELPATH: vars.relpath,
    FILE_DIR: vars.dir,
    FILE_NAME: vars.name,
    FILE_STEM: vars.stem,
    FILE_EXT: vars.ext,
    ATTEMPT: String(input.attempt),
    MAX_ATTEMPTS: String(input.options.maxAttempts),
    COVERAGE_CMD: input.options.coverageCommand,
    COVERAGE_SUMMARY_FILE: input.options.coverageSummaryFile,
    CURRENT_COVERAGE_PCT: formatPct(input.currentCoverage),
    TARGET_COVERAGE_PCT: formatPct(input.options.coverageTargetPct),
    MIN_COVERAGE_DELTA: formatPct(input.options.minCoverageDelta),
    COVERAGE_EXIT_CODE: input.coverageExitCode,
    COVERAGE_OUTPUT: input.coverageOutput
  });
}

export function buildCoverageExtraVars(
  currentCoverage: number,
  options: IncreaseCoverageOptions,
  attempt: number | string
): Record<string, string> {
  return {
    current_coverage_pct: formatPct(currentCoverage),
    target_coverage_pct: formatPct(options.coverageTargetPct),
    min_coverage_delta: formatPct(options.minCoverageDelta),
    attempt: String(attempt),
    max_attempts: String(options.maxAttempts)
  };
}

export async function rollbackAttempt(
  scopeGuard: GitScopeGuard | null,
  snapshot: GitChangeSnapshot | null
): Promise<boolean> {
  if (scopeGuard === null || snapshot === null) {
    return false;
  }
  const restored = await restoreGitChangesSinceSnapshot(scopeGuard, snapshot);
  return restored !== null;
}
