/**
 * Intent: Discover runnable source files from user-provided targets for downstream processing.
 * Purpose: Resolve `DiscoverOptions.targets`, recurse directories, and filter by extension, ignore names, and test-detection rules.
 * Mappings: `DiscoverOptions` -> `discoverFilesWithReport` (`runnableFiles`, `skippedTestFiles`) and `discoverFiles` (`runnableFiles` only); deps: `node:fs`, `node:path`, `process.stderr`.
 * Side effects: Reads filesystem state via `fs.stat`/`fs.readdir`; writes missing-target warnings to stderr.
 */
import { promises as fs } from "node:fs";
import path from "node:path";

export interface DiscoverOptions {
  cwd: string;
  targets: string[];
  extensions: string[];
  ignoreNames: string[];
  excludeTests: boolean;
}

export interface DiscoverReport {
  runnableFiles: string[];
  skippedTestFiles: string[];
}

const TEST_DIRECTORY_NAMES = new Set([
  "__snapshots__",
  "__tests__",
  "cypress",
  "e2e",
  "spec",
  "specs",
  "test",
  "tests"
]);

const TEST_FILE_PATTERNS: RegExp[] = [
  /\.(test|spec|e2e|cy)\.[^.]+$/i,
  /(^|[._-])(test|spec|e2e|cy)\.[^.]+$/i
];

function hasAllowedExtension(filePath: string, allowed: Set<string>): boolean {
  if (allowed.size === 0) {
    return true;
  }
  return allowed.has(path.extname(filePath).toLowerCase());
}

function isTestDirectoryName(name: string): boolean {
  return TEST_DIRECTORY_NAMES.has(name.toLowerCase());
}

function isTestFile(filePath: string): boolean {
  const normalized = filePath.replaceAll(path.sep, "/");
  const parts = normalized.split("/");
  const fileName = parts[parts.length - 1] ?? "";

  for (const segment of parts.slice(0, -1)) {
    if (isTestDirectoryName(segment)) {
      return true;
    }
  }

  for (const pattern of TEST_FILE_PATTERNS) {
    if (pattern.test(fileName)) {
      return true;
    }
  }

  return false;
}

async function walkDir(
  dirPath: string,
  allowedExt: Set<string>,
  ignoreNames: Set<string>,
  excludeTests: boolean,
  runnableFiles: string[],
  skippedTestFiles: string[]
): Promise<void> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (ignoreNames.has(entry.name)) {
      continue;
    }

    const entryPath = path.join(dirPath, entry.name);

    if (entry.isDirectory()) {
      await walkDir(
        entryPath,
        allowedExt,
        ignoreNames,
        excludeTests,
        runnableFiles,
        skippedTestFiles
      );
      continue;
    }

    if (!entry.isFile() || !hasAllowedExtension(entryPath, allowedExt)) {
      continue;
    }

    if (excludeTests && isTestFile(entryPath)) {
      skippedTestFiles.push(entryPath);
      continue;
    }

    runnableFiles.push(entryPath);
  }
}

function dedupe(items: string[]): string[] {
  const deduped = new Set<string>();
  for (const item of items) {
    deduped.add(item);
  }
  return Array.from(deduped);
}

export async function discoverFilesWithReport(
  options: DiscoverOptions
): Promise<DiscoverReport> {
  const allowedExt = new Set(options.extensions.map((ext) => ext.toLowerCase()));
  const ignoreNames = new Set(options.ignoreNames);
  const runnableFiles: string[] = [];
  const skippedTestFiles: string[] = [];

  for (const target of options.targets) {
    const resolved = path.resolve(options.cwd, target);
    let stat;

    try {
      stat = await fs.stat(resolved);
    } catch {
      process.stderr.write(`[warn] Target not found, skipping: ${target}\n`);
      continue;
    }

    if (stat.isDirectory()) {
      await walkDir(
        resolved,
        allowedExt,
        ignoreNames,
        options.excludeTests,
        runnableFiles,
        skippedTestFiles
      );
      continue;
    }

    if (!stat.isFile() || !hasAllowedExtension(resolved, allowedExt)) {
      continue;
    }

    if (options.excludeTests && isTestFile(resolved)) {
      skippedTestFiles.push(resolved);
      continue;
    }

    runnableFiles.push(resolved);
  }

  return {
    runnableFiles: dedupe(runnableFiles),
    skippedTestFiles: dedupe(skippedTestFiles)
  };
}

export async function discoverFiles(options: DiscoverOptions): Promise<string[]> {
  const report = await discoverFilesWithReport(options);
  return report.runnableFiles;
}
