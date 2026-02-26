/**
 * Intent: Support the increase-coverage loop with a normalized snapshot of line coverage by file.
 * Purpose: Exposes `runCoverageSnapshot`, `readCoverageSnapshot`, and `getCoveragePctForFile` around Istanbul summary parsing.
 * Mappings: `IncreaseCoverageOptions` -> `CoverageRunResult`; `coverage-summary.json` entries -> `CoverageSnapshot.linesPctByRelPath`.
 * Mappings: Depends on `runShellCommandCapture`, `normalizeRelPath`, and `fs.readFile` for execution, path normalization, and loading data.
 * Side effects: Removes stale coverage summary output, executes a shell coverage command, and reads the configured coverage summary file from disk.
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

interface CoveragePathFrame {
  depth: number;
  name: string;
}

const MIN_COVERAGE_PARSE_CAPTURE_CHARS = 200_000;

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

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function trimCoverageOutput(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) {
    return raw;
  }
  return `...[truncated]\n${raw.slice(raw.length - maxChars)}`;
}

function extractCoverageBodyLine(rawLine: string): string | null {
  const trimmed = rawLine.trimStart();
  if (trimmed.startsWith("#")) {
    return trimmed.replace(/^#\s?/, "");
  }
  if (trimmed.startsWith("ℹ")) {
    return trimmed.replace(/^ℹ\s?/, "");
  }
  return null;
}

function parseNodeCoverageSnapshotFromOutput(
  cwd: string,
  output: string
): CoverageSnapshot | null {
  if (!/end of coverage report/i.test(output)) {
    return null;
  }

  const linesPctByRelPath = new Map<string, number>();
  const stack: CoveragePathFrame[] = [];

  const lines = output.split(/\r?\n/);
  for (const rawLine of lines) {
    const body = extractCoverageBodyLine(rawLine);
    if (body === null) {
      continue;
    }
    if (!body.includes("|")) {
      continue;
    }
    if (/^-{3,}$/.test(body.trim())) {
      continue;
    }

    const [rawNameCell, rawLinesPctCell] = body.split("|");
    if (rawNameCell === undefined || rawLinesPctCell === undefined) {
      continue;
    }

    const nameCell = rawNameCell.replace(/\s+$/g, "");
    const name = nameCell.trim();
    if (!name) {
      continue;
    }
    if (
      /^file$/i.test(name) ||
      /^all files$/i.test(name) ||
      /^end of coverage report$/i.test(name)
    ) {
      continue;
    }

    const depth = nameCell.length - nameCell.trimStart().length;
    const linesPct = Number.parseFloat(rawLinesPctCell.trim());
    if (!Number.isFinite(linesPct)) {
      while (stack.length > 0 && stack[stack.length - 1].depth >= depth) {
        stack.pop();
      }
      stack.push({ depth, name });
      continue;
    }

    if (!/\.[A-Za-z0-9]+$/.test(name)) {
      continue;
    }

    const parents = stack
      .filter((frame) => frame.depth < depth)
      .map((frame) => frame.name);
    const relPath = normalizeRelPath(path.join(...parents, name)).replace(/^\.\//, "");
    if (!relPath) {
      continue;
    }
    linesPctByRelPath.set(relPath, clampPct(linesPct));
  }

  if (linesPctByRelPath.size === 0) {
    return null;
  }
  return { linesPctByRelPath };
}

async function writeCoverageSummaryFromSnapshot(
  summaryFilePath: string,
  snapshot: CoverageSnapshot
): Promise<void> {
  const entries = Array.from(snapshot.linesPctByRelPath.entries()).sort((a, b) =>
    a[0].localeCompare(b[0])
  );
  const average =
    entries.length === 0
      ? 0
      : entries.reduce((sum, [, pct]) => sum + pct, 0) / entries.length;

  const summary: Record<string, { lines: { pct: number } }> = {
    total: { lines: { pct: Number(average.toFixed(2)) } }
  };
  for (const [relPath, pct] of entries) {
    summary[relPath] = { lines: { pct: Number(pct.toFixed(2)) } };
  }

  await fs.mkdir(path.dirname(summaryFilePath), { recursive: true });
  await fs.writeFile(summaryFilePath, JSON.stringify(summary), "utf8");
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

export function hasCoverageEntryForFile(
  snapshot: CoverageSnapshot,
  cwd: string,
  filePath: string
): boolean {
  const relPath = normalizeRelPath(path.relative(cwd, filePath) || filePath);
  const normalizedRelPath = relPath.replace(/^\.\//, "");
  return snapshot.linesPctByRelPath.has(normalizedRelPath);
}

export async function runCoverageSnapshot(
  options: IncreaseCoverageOptions
): Promise<CoverageRunResult> {
  if (!options.dryRun) {
    try {
      await fs.rm(options.coverageSummaryFile, { force: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        exitCode: 1,
        output: `[coverage] failed to reset summary file before run: ${message}`,
        snapshot: null
      };
    }
  }

  const parserCaptureLimit = Math.max(
    MIN_COVERAGE_PARSE_CAPTURE_CHARS,
    options.coverageOutputLimitChars
  );
  const commandResult = await runShellCommandCapture(
    options.coverageCommand,
    options.cwd,
    process.env,
    options.dryRun,
    parserCaptureLimit
  );
  const surfacedOutput = trimCoverageOutput(
    commandResult.combined,
    options.coverageOutputLimitChars
  );
  if (commandResult.exitCode !== 0) {
    return {
      exitCode: commandResult.exitCode,
      output: surfacedOutput,
      snapshot: null
    };
  }

  if (options.dryRun) {
    return {
      exitCode: 0,
      output: surfacedOutput,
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
    const parsedFromOutput = parseNodeCoverageSnapshotFromOutput(
      options.cwd,
      commandResult.combined
    );
    if (parsedFromOutput !== null) {
      try {
        await writeCoverageSummaryFromSnapshot(
          options.coverageSummaryFile,
          parsedFromOutput
        );
      } catch (writeError) {
        const writeMessage =
          writeError instanceof Error ? writeError.message : String(writeError);
        return {
          exitCode: 1,
          output: [surfacedOutput, `[coverage] ${writeMessage}`]
            .filter((part) => part.trim().length > 0)
            .join("\n"),
          snapshot: null
        };
      }

      return {
        exitCode: 0,
        output: [
          surfacedOutput,
          "[coverage] synthesized summary from command output"
        ]
          .filter((part) => part.trim().length > 0)
          .join("\n"),
        snapshot: parsedFromOutput
      };
    }

    const message = error instanceof Error ? error.message : String(error);
    return {
      exitCode: 1,
      output: [surfacedOutput, `[coverage] ${message}`]
        .filter((part) => part.trim().length > 0)
        .join("\n"),
      snapshot: null
    };
  }
}
