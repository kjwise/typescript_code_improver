/**
 * Intent: Support the increase-coverage loop with a normalized snapshot of line coverage by file.
 * Purpose: Exposes `runCoverageSnapshot`, `readCoverageSnapshot`, and `getCoveragePctForFile` around Istanbul summary parsing.
 * Mappings: `IncreaseCoverageOptions` -> `CoverageRunResult`; `coverage-summary.json` entries -> `CoverageSnapshot.linesPctByRelPath`.
 * Mappings: Depends on `runShellCommandCapture`, `normalizeRelPath`, and `fs.readFile` for execution, path normalization, and loading data.
 * Side effects: Executes a shell coverage command and reads the configured coverage summary file from disk.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { normalizeRelPath, runShellCommandCapture } from "./shared";
import { IncreaseCoverageOptions } from "./increaseCoverageTypes";

interface IstanbulLinesSummary {
  pct?: number;
}

interface IstanbulFileSummary {
  lines?: IstanbulLinesSummary;
}

interface IstanbulCoverageSummary {
  [filePath: string]: IstanbulFileSummary | unknown;
}

export interface CoverageSnapshot {
  linesPctByRelPath: Map<string, number>;
}

export interface CoverageRunResult {
  exitCode: number;
  output: string;
  snapshot: CoverageSnapshot | null;
}

function normalizeCoverageEntryPath(cwd: string, rawPath: string): string {
  const resolved = path.isAbsolute(rawPath) ? path.relative(cwd, rawPath) : rawPath;
  return normalizeRelPath(resolved).replace(/^\.\//, "");
}

function parseLinesPct(entry: unknown): number | null {
  if (!entry || typeof entry !== "object") {
    return null;
  }
  const lines = (entry as IstanbulFileSummary).lines;
  const pct = lines?.pct;
  if (!Number.isFinite(pct)) {
    return null;
  }
  return Math.max(0, Math.min(100, Number(pct)));
}

export async function readCoverageSnapshot(
  cwd: string,
  summaryFilePath: string
): Promise<CoverageSnapshot> {
  const raw = await fs.readFile(summaryFilePath, "utf8");
  const parsed = JSON.parse(raw) as IstanbulCoverageSummary;
  const linesPctByRelPath = new Map<string, number>();

  for (const [rawPath, entry] of Object.entries(parsed)) {
    if (rawPath === "total") {
      continue;
    }
    const pct = parseLinesPct(entry);
    if (pct === null) {
      continue;
    }
    linesPctByRelPath.set(normalizeCoverageEntryPath(cwd, rawPath), pct);
  }

  return { linesPctByRelPath };
}

export function getCoveragePctForFile(
  snapshot: CoverageSnapshot,
  cwd: string,
  filePath: string
): number {
  const relPath = normalizeRelPath(path.relative(cwd, filePath) || filePath);
  const normalizedRelPath = relPath.replace(/^\.\//, "");
  return snapshot.linesPctByRelPath.get(normalizedRelPath) ?? 0;
}

export async function runCoverageSnapshot(
  options: IncreaseCoverageOptions
): Promise<CoverageRunResult> {
  const commandResult = await runShellCommandCapture(
    options.coverageCommand,
    options.cwd,
    process.env,
    options.dryRun,
    options.coverageOutputLimitChars
  );
  if (commandResult.exitCode !== 0) {
    return {
      exitCode: commandResult.exitCode,
      output: commandResult.combined,
      snapshot: null
    };
  }

  if (options.dryRun) {
    return {
      exitCode: 0,
      output: commandResult.combined,
      snapshot: { linesPctByRelPath: new Map<string, number>() }
    };
  }

  try {
    const snapshot = await readCoverageSnapshot(options.cwd, options.coverageSummaryFile);
    return {
      exitCode: 0,
      output: commandResult.combined,
      snapshot
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      exitCode: 1,
      output: [commandResult.combined, `[coverage] ${message}`]
        .filter((part) => part.trim().length > 0)
        .join("\n"),
      snapshot: null
    };
  }
}
