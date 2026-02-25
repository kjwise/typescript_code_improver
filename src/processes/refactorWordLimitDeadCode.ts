/**
 * Intent: Gate and orchestrate a safe dead-code prepass before word-limit refactors.
 * Purpose: Parse `PRE_REFACTOR_DEAD_CODE`, run bounded safe passes via `runSingleSafePass`, and expose restoration of original file contents.
 * Mappings: `parsePreRefactorDeadCodeMode(rawValue)` -> `"off" | "safe"`; `runSafeDeadCodePrepass(cwd, targetFiles)` -> `SafeDeadCodePrepassResult`; deps: `runSingleSafePass`, `normalizeTargetSet`, `toRelPath`.
 * Side effects: Reads/writes target source files through `runSingleSafePass`; `restoreOriginalContents` writes files with `fs.writeFile`.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  normalizeTargetSet,
  toRelPath
} from "./refactorWordLimitDeadCodeHelpers";
import { runSingleSafePass } from "./refactorWordLimitDeadCodePass";

const MAX_PASS_COUNT = 8;

export type PreRefactorDeadCodeMode = "off" | "safe";

export interface SafeDeadCodePrepassResult {
  changedRelPaths: string[];
  originalContentsByPath: Map<string, string>;
  appliedEditCount: number;
  skippedDiagnostics: number;
  previewChangedRelPaths: string[];
}

export function parsePreRefactorDeadCodeMode(
  rawValue: string | undefined
): PreRefactorDeadCodeMode {
  const normalized = rawValue?.trim().toLowerCase();
  if (!normalized || ["0", "off", "false", "no"].includes(normalized)) {
    return "off";
  }
  if (["1", "safe", "true", "yes"].includes(normalized)) {
    return "safe";
  }
  throw new Error(
    `PRE_REFACTOR_DEAD_CODE must be one of: off|safe (received: ${rawValue})`
  );
}

export async function runSafeDeadCodePrepass(
  cwd: string,
  targetFiles: string[]
): Promise<SafeDeadCodePrepassResult> {
  const normalizedCwd = path.resolve(cwd);
  const targetSet = normalizeTargetSet(targetFiles);
  const originalContentsByPath = new Map<string, string>();
  const changedAbsPaths = new Set<string>();
  let appliedEditCount = 0;
  let skippedDiagnostics = 0;

  for (let pass = 1; pass <= MAX_PASS_COUNT; pass += 1) {
    const passResult = await runSingleSafePass(
      normalizedCwd,
      targetSet,
      true,
      originalContentsByPath
    );
    appliedEditCount += passResult.appliedEditCount;
    skippedDiagnostics += passResult.skippedDiagnostics;
    for (const changedAbsPath of passResult.changedAbsPaths) {
      changedAbsPaths.add(changedAbsPath);
    }

    if (passResult.changedAbsPaths.length === 0) {
      break;
    }

    if (pass === MAX_PASS_COUNT) {
      throw new Error(
        `safe dead-code prepass did not converge after ${MAX_PASS_COUNT} passes`
      );
    }
  }

  const preview = await runSingleSafePass(
    normalizedCwd,
    targetSet,
    false,
    new Map<string, string>()
  );

  return {
    changedRelPaths: Array.from(changedAbsPaths)
      .map((absPath) => toRelPath(normalizedCwd, absPath))
      .sort((a, b) => a.localeCompare(b)),
    originalContentsByPath,
    appliedEditCount,
    skippedDiagnostics,
    previewChangedRelPaths: preview.changedAbsPaths
      .map((absPath) => toRelPath(normalizedCwd, absPath))
      .sort((a, b) => a.localeCompare(b))
  };
}

export async function restoreOriginalContents(
  contentsByPath: Map<string, string>
): Promise<void> {
  for (const [absPath, content] of contentsByPath.entries()) {
    await fs.writeFile(absPath, content, "utf8");
  }
}
