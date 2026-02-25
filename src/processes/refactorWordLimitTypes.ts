/**
 * Intent: Centralize shared type contracts for the per-file word-limit refactor loop.
 * Purpose: Define stable option and result shapes consumed across refactorWordLimit process modules.
 * Mappings: RefactorOptions -> run configuration; TestBaseline/TestDrift -> test state deltas;
 * Mappings: CandidateFile/NonTargetLineLossViolation -> candidate ranking and scope-guard reporting.
 * Mappings: Depends on PreRefactorDeadCodeMode from ./refactorWordLimitDeadCode.
 * Side effects: none.
 */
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
