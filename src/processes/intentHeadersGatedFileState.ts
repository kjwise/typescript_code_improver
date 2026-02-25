/**
 * Intent: Keep gated intent-header runs from leaving test-file drift in the working tree.
 * Purpose: Provides file-state helpers to snapshot test files and restore changed/missing files after an attempt.
 * Mappings: `testFiles` -> `Map<filePath, baselineContent>` via `createTestBaseline`; `{ options, baseline }` -> `restoreChangedTests` boolean using `discoverFilesWithReport`, `readFileText`, and `fs`.
 * Side effects: Reads/writes/removes files on disk, creates parent directories, and writes a warning to `process.stderr` when restoration is needed.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { discoverFilesWithReport } from "../discover";
import { readFileText } from "./shared";
import { IntentHeadersGatedOptions } from "./intentHeadersGatedOptions";

export async function readOrNull(filePath: string): Promise<string | null> {
  return readFileText(filePath).catch(() => null);
}

async function restoreFile(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

export async function restoreIfChanged(
  filePath: string,
  previousContent: string
): Promise<void> {
  if ((await readOrNull(filePath)) !== previousContent) {
    await restoreFile(filePath, previousContent);
  }
}

export function toRelPath(cwd: string, filePath: string): string {
  const rel = path.relative(cwd, filePath) || path.basename(filePath);
  return rel.replaceAll(path.sep, "/");
}

export async function createTestBaseline(testFiles: string[]): Promise<Map<string, string>> {
  const baseline = new Map<string, string>();
  for (const testFile of testFiles) {
    baseline.set(testFile, (await readOrNull(testFile)) ?? "");
  }
  return baseline;
}

export async function restoreChangedTests(
  options: IntentHeadersGatedOptions,
  baseline: Map<string, string>
): Promise<boolean> {
  const discovery = await discoverFilesWithReport({
    cwd: options.cwd,
    targets: options.targets,
    extensions: options.extensions,
    ignoreNames: options.ignoreNames,
    excludeTests: true
  });

  const current = new Set(discovery.skippedTestFiles);
  const toRestore: string[] = [];
  const toDelete: string[] = [];

  for (const [testFile, baselineContent] of baseline.entries()) {
    if (!current.has(testFile)) {
      toRestore.push(testFile);
      continue;
    }
    const next = await readOrNull(testFile);
    if (next === null || next !== baselineContent) {
      toRestore.push(testFile);
    }
  }

  for (const testFile of current) {
    if (!baseline.has(testFile)) {
      toDelete.push(testFile);
    }
  }

  if (toRestore.length === 0 && toDelete.length === 0) {
    return false;
  }

  process.stderr.write("[warn] test files changed; restoring\n");
  for (const testFile of toRestore) {
    const baselineContent = baseline.get(testFile);
    if (baselineContent === undefined) {
      continue;
    }
    await fs.mkdir(path.dirname(testFile), { recursive: true });
    await fs.writeFile(testFile, baselineContent, "utf8");
  }
  for (const testFile of toDelete) {
    await fs.rm(testFile, { force: true });
  }

  return true;
}
