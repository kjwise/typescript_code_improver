import { PreRefactorDeadCodeMode } from "./refactorWordLimitDeadCode";

export interface RefactorOptions {
  cwd: string;
  targets: string[];
  extensions: string[];
  ignoreNames: string[];
  wordLimit: number;
  maxAttempts: number;
  testCommand: string;
  promptTemplate: string;
  agentCommand: string;
  dryRun: boolean;
  testOutputLimitChars: number;
  enforceScope: boolean;
  scopeAllowAdditionalFiles: boolean;
  scopeMaxAdditionalFiles: number;
  scopeMaxNonTargetLineLoss: number;
  autoCommitPerFile: boolean;
  preRefactorDeadCodeMode: PreRefactorDeadCodeMode;
}

export interface TestBaseline {
  contentsByPath: Map<string, string>;
}

export interface TestDrift {
  added: string[];
  removed: string[];
  modified: string[];
}

export interface CandidateFile {
  filePath: string;
  wordCount: number;
}

export interface NonTargetLineLossViolation {
  maxAllowed: number;
  totalLineLoss: number;
  perFileLosses: Array<{ relPath: string; lineLoss: number }>;
}
