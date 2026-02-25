/**
 * Intent: Define shared type contracts for the increase-coverage workflow.
 * Purpose: Export `IncreaseCoverageOptions` and `CoverageCandidate` so callers and process code use the same input and candidate shapes.
 * Mappings: coverage-run settings (`cwd`, `targets`, `coverageCommand`, `coverageSummaryFile`, thresholds) -> `IncreaseCoverageOptions`; candidate path + baseline percent -> `CoverageCandidate`; dependencies: none (type-only module).
 * Side effects: none.
 */
export interface IncreaseCoverageOptions {
  cwd: string;
  targets: string[];
  extensions: string[];
  ignoreNames: string[];
  failFast: boolean;
  maxAttempts: number;
  coverageCommand: string;
  coverageSummaryFile: string;
  coverageScopeAllowFiles: string[];
  coverageTargetPct: number;
  minCoverageDelta: number;
  promptTemplate: string;
  agentCommand: string;
  dryRun: boolean;
  coverageOutputLimitChars: number;
  enforceScope: boolean;
  scopeMaxTestFiles: number;
}

export interface CoverageCandidate {
  filePath: string;
  baselineCoveragePct: number;
}
