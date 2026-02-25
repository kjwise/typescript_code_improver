/**
 * Intent: Guard test files during refactor loops so non-test edits do not persist test drift.
 * Purpose: Snapshot test files, detect added/removed/modified drift, restore baseline files, and report drift details.
 * Mappings: testFiles[] -> TestBaseline via createTestBaseline; RefactorOptions + TestBaseline -> TestDrift via detectTestDrift.
 * Mappings: TestBaseline + TestDrift -> restored on-disk tests via restoreTestsToBaseline; drift -> stderr output via printDriftDetails.
 * Side effects: Reads/writes/removes files with node:fs, creates parent directories, and writes warnings to process.stderr.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { discoverFilesWithReport } from "../discover";
import {
  RefactorOptions,
  TestBaseline,
  TestDrift
} from "./refactorWordLimitTypes";
import { safeReadFile } from "./refactorWordLimitFileState";
import { readFileText } from "./shared";

export function hasTestDrift(drift: TestDrift): boolean {
  return drift.added.length > 0 || drift.removed.length > 0 || drift.modified.length > 0;
}

function sortByPath(values: string[]): string[] {
  return values.slice().sort((a, b) => a.localeCompare(b));
}

export async function createTestBaseline(testFiles: string[]): Promise<TestBaseline> {
  const contentsByPath = new Map<string, string>();
  for (const testFile of testFiles) {
    contentsByPath.set(testFile, await readFileText(testFile));
  }
  return { contentsByPath };
}

export async function detectTestDrift(
  options: RefactorOptions,
  baseline: TestBaseline
): Promise<TestDrift> {
  const discovery = await discoverFilesWithReport({
    cwd: options.cwd,
    targets: options.targets,
    extensions: options.extensions,
    ignoreNames: options.ignoreNames,
    excludeTests: true
  });

  const currentSet = new Set(discovery.skippedTestFiles);
  const baselineSet = new Set(baseline.contentsByPath.keys());
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];

  for (const baselinePath of baselineSet) {
    if (!currentSet.has(baselinePath)) {
      removed.push(baselinePath);
      continue;
    }

    const baselineContent = baseline.contentsByPath.get(baselinePath);
    if (baselineContent === undefined) {
      continue;
    }

    const currentContent = await safeReadFile(baselinePath);
    if (currentContent === null) {
      modified.push(baselinePath);
      continue;
    }
    if (currentContent !== baselineContent) {
      modified.push(baselinePath);
    }
  }

  for (const currentPath of currentSet) {
    if (!baselineSet.has(currentPath)) {
      added.push(currentPath);
    }
  }

  return {
    added: sortByPath(added),
    removed: sortByPath(removed),
    modified: sortByPath(modified)
  };
}

export async function restoreTestsToBaseline(
  baseline: TestBaseline,
  drift: TestDrift
): Promise<void> {
  const pathsToRestore = [...drift.removed, ...drift.modified];

  for (const testPath of pathsToRestore) {
    const baselineContent = baseline.contentsByPath.get(testPath);
    if (baselineContent === undefined) {
      continue;
    }
    await fs.mkdir(path.dirname(testPath), { recursive: true });
    await fs.writeFile(testPath, baselineContent, "utf8");
  }

  for (const testPath of drift.added) {
    await fs.rm(testPath, { force: true });
  }
}

export function printDriftDetails(cwd: string, drift: TestDrift): void {
  if (!hasTestDrift(drift)) {
    return;
  }

  const lines = [
    ...drift.modified.map((value) => `  modified: ${path.relative(cwd, value)}`),
    ...drift.removed.map((value) => `  removed: ${path.relative(cwd, value)}`),
    ...drift.added.map((value) => `  added: ${path.relative(cwd, value)}`)
  ];

  process.stderr.write("[warn] test files were changed by AI; restoring baseline\n");
  process.stderr.write(`${lines.join("\n")}\n`);
}
