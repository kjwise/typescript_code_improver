/*
 * Intent: Preserve per-attempt file safety during iterative refactors so failed attempts can be rolled back.
 * Purpose: Implements read/restore helpers, sibling baseline capture, and non-target line-loss checks.
 * Mappings: `safeReadFile`/`restoreFileIfChanged`/`rollbackAttemptChanges` map file path + prior content -> restored state; `detectNonTargetLineLossViolation` maps `{allowedRelPaths, baseline}` -> `NonTargetLineLossViolation | null` via `readFileText`, `restoreGitChangesSinceSnapshot`, and `node:fs`.
 * Side effects: Reads and writes files (`fs.readdir`, `fs.writeFile`, `readFileText`) and emits rollback warnings to `process.stderr`.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import {
  GitScopeGuard,
  isLikelyTestRelPath,
  readFileText,
  restoreGitChangesSinceSnapshot
} from "./shared";
import {
  NonTargetLineLossViolation,
  RefactorOptions
} from "./refactorWordLimitTypes";

export async function safeReadFile(filePath: string): Promise<string | null> {
  try {
    return await readFileText(filePath);
  } catch {
    return null;
  }
}

async function restoreFileContent(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

export async function restoreFileIfChanged(
  filePath: string,
  previousContent: string
): Promise<void> {
  const current = await safeReadFile(filePath);
  if (current === previousContent) {
    return;
  }
  await restoreFileContent(filePath, previousContent);
}

export async function rollbackAttemptChanges(
  scopeGuard: GitScopeGuard | null,
  attemptScopeSnapshot: Set<string> | null,
  filePath: string,
  previousContent: string
): Promise<void> {
  if (scopeGuard !== null && attemptScopeSnapshot !== null) {
    const restored = await restoreGitChangesSinceSnapshot(
      scopeGuard,
      attemptScopeSnapshot
    );
    if (restored !== null) {
      return;
    }
    process.stderr.write(
      "[warn] git rollback failed; restoring target file only for this attempt\n"
    );
  }
  await restoreFileIfChanged(filePath, previousContent);
}

export function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/");
}

function resolveFromRelPath(cwd: string, relPath: string): string {
  return path.resolve(cwd, ...relPath.split("/"));
}

function deterministicLineCount(content: string | null): number {
  if (!content) {
    return 0;
  }
  const normalized = content.replace(/\r\n/g, "\n");
  if (!normalized) {
    return 0;
  }
  return normalized.endsWith("\n")
    ? normalized.slice(0, normalized.length - 1).split("\n").length
    : normalized.split("\n").length;
}

export async function captureSiblingScopeBaseline(
  options: RefactorOptions,
  targetFilePath: string
): Promise<Map<string, string | null>> {
  const baseline = new Map<string, string | null>();
  const targetDir = path.dirname(targetFilePath);
  let entries: Array<{ name: string; isFile: boolean }> = [];
  try {
    const dirEntries = await fs.readdir(targetDir, { withFileTypes: true });
    entries = dirEntries.map((entry) => ({ name: entry.name, isFile: entry.isFile() }));
  } catch {
    return baseline;
  }

  const allowedExtensions = new Set(options.extensions.map((ext) => ext.toLowerCase()));
  for (const entry of entries) {
    if (!entry.isFile) {
      continue;
    }

    const siblingPath = path.join(targetDir, entry.name);
    if (siblingPath === targetFilePath) {
      continue;
    }

    const siblingRelPath = normalizeRelPath(path.relative(options.cwd, siblingPath));
    if (isLikelyTestRelPath(siblingRelPath)) {
      continue;
    }

    if (allowedExtensions.size > 0) {
      const siblingExt = path.extname(siblingPath).toLowerCase();
      if (!allowedExtensions.has(siblingExt)) {
        continue;
      }
    }

    baseline.set(siblingRelPath, await safeReadFile(siblingPath));
  }

  return baseline;
}

export async function detectNonTargetLineLossViolation(
  options: RefactorOptions,
  allowedRelPaths: string[],
  targetRelPath: string,
  baseline: Map<string, string | null>
): Promise<NonTargetLineLossViolation | null> {
  const losses: Array<{ relPath: string; lineLoss: number }> = [];
  let totalLineLoss = 0;

  for (const relPath of allowedRelPaths) {
    if (relPath === targetRelPath) {
      continue;
    }

    const beforeContent = baseline.get(relPath) ?? null;
    const afterContent = await safeReadFile(resolveFromRelPath(options.cwd, relPath));
    const lineLoss = Math.max(
      0,
      deterministicLineCount(beforeContent) - deterministicLineCount(afterContent)
    );
    if (lineLoss <= 0) {
      continue;
    }

    losses.push({ relPath, lineLoss });
    totalLineLoss += lineLoss;
  }

  if (totalLineLoss <= options.scopeMaxNonTargetLineLoss) {
    return null;
  }

  losses.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return {
    maxAllowed: options.scopeMaxNonTargetLineLoss,
    totalLineLoss,
    perFileLosses: losses
  };
}
