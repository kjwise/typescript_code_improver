export interface IncreaseCoverageOptions {
  cwd: string;
  targets: string[];
  extensions: string[];
  ignoreNames: string[];
  failFast: boolean;
  maxAttempts: number;
  coverageCommand: string;
  coverageSummaryFile: string;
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
