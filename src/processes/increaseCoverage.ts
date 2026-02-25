/*
 * Intent: Orchestrate per-file coverage-increase runs for production sources in the current repo.
 * Purpose: Load increase-coverage options, discover runnable files, compute baselines, and process low-coverage candidates in order.
 * Mappings: process.env + discovered files -> filtered CoverageCandidate[] -> processCoverageCandidate(...) outcomes; deps: discoverFilesWithReport, runCoverageSnapshot/getCoveragePctForFile, processCoverageCandidate.
 * Side effects: Writes progress/fatal logs to stdout/stderr, executes configured coverage command, interacts with git scope guard state, and sets process exit status.
 */
import path from "node:path";
import { discoverFilesWithReport } from "../discover";
import {
  CoverageSnapshot,
  getCoveragePctForFile,
  runCoverageSnapshot
} from "./increaseCoverageCoverage";
import { processCoverageCandidate } from "./increaseCoverageCandidate";
import { loadIncreaseCoverageOptions } from "./increaseCoverageOptions";
import { CoverageCandidate } from "./increaseCoverageTypes";
import { advanceGitScopeGuardBaseline, createGitScopeGuard } from "./shared";

const OPPORTUNISTIC_CONVERGED_PCT = 95;

function trimCoverageFeedbackForPrompt(raw: string, maxChars: number): string {
  const normalized = raw.trim();
  if (!normalized) {
    return "";
  }
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, maxChars)}\n...[truncated]`;
}

function formatPct(value: number): string {
  return value.toFixed(2);
}

function buildCoverageSnapshotExcerpt(
  snapshot: CoverageSnapshot,
  cwd: string,
  filePaths: string[]
): string {
  const entries = filePaths
    .map((filePath) => ({
      relPath: path.relative(cwd, filePath) || filePath,
      pct: getCoveragePctForFile(snapshot, cwd, filePath)
    }))
    .sort(
      (left, right) => left.pct - right.pct || left.relPath.localeCompare(right.relPath)
    );

  if (entries.length === 0) {
    return "";
  }

  const maxEntries = 25;
  const lines = [
    "Baseline coverage report (line % for selected files, ascending):",
    ...entries
      .slice(0, maxEntries)
      .map((entry) => `- ${entry.relPath}: ${formatPct(entry.pct)}%`)
  ];
  if (entries.length > maxEntries) {
    lines.push(`- ... ${entries.length - maxEntries} more file(s)`);
  }
  return lines.join("\n");
}

function buildBaselineCoverageFeedback(
  rawOutput: string,
  snapshot: CoverageSnapshot,
  cwd: string,
  filePaths: string[],
  maxChars: number
): string {
  const sections: string[] = [];
  const coverageExcerpt = buildCoverageSnapshotExcerpt(snapshot, cwd, filePaths);
  if (coverageExcerpt.length > 0) {
    sections.push(coverageExcerpt);
  }

  const normalizedOutput = rawOutput.trim();
  if (normalizedOutput.length > 0) {
    sections.push(`Coverage command output:\n${normalizedOutput}`);
  }

  if (sections.length === 0) {
    return "";
  }

  return trimCoverageFeedbackForPrompt(sections.join("\n\n"), maxChars);
}

async function main(): Promise<void> {
  const options = await loadIncreaseCoverageOptions(process.env);

  if (!options.dryRun && !options.agentCommand) {
    throw new Error(
      "AI_AGENT_CMD is required. Example: AI_AGENT_CMD='codex exec {prompt}'"
    );
  }
  if (!options.enforceScope) {
    throw new Error("increase-coverage requires ENFORCE_SCOPE=1");
  }

  const discovery = await discoverFilesWithReport({
    cwd: options.cwd,
    targets: options.targets,
    extensions: options.extensions,
    ignoreNames: options.ignoreNames,
    excludeTests: true
  });
  if (discovery.runnableFiles.length === 0) {
    process.stderr.write("[warn] no production files found under TARGETS\n");
    process.exitCode = 1;
    return;
  }

  let scopeGuard = options.dryRun ? null : await createGitScopeGuard(options.cwd);
  if (!options.dryRun && scopeGuard === null) {
    throw new Error(
      "increase-coverage requires a git repository (scope guard unavailable)"
    );
  }
  if (scopeGuard !== null) {
    process.stdout.write(
      "[info] git scope guard enabled (test-file edits + allowed coverage artifacts)\n"
    );
  }

  let baselineCoverageByFile = new Map<string, number>();
  let baselineFeedback = "";
  if (!options.dryRun) {
    process.stdout.write(`[coverage] baseline: ${options.coverageCommand}\n`);
    const baselineCoverage = await runCoverageSnapshot(options);
    if (baselineCoverage.exitCode !== 0 || baselineCoverage.snapshot === null) {
      process.stderr.write("[fatal] baseline coverage command failed\n");
      if (baselineCoverage.output.trim()) {
        process.stderr.write(`${baselineCoverage.output.trim()}\n`);
      }
      process.exitCode = 1;
      return;
    }
    baselineFeedback = buildBaselineCoverageFeedback(
      baselineCoverage.output,
      baselineCoverage.snapshot,
      options.cwd,
      discovery.runnableFiles,
      Math.min(4_000, options.coverageOutputLimitChars)
    );

    for (const filePath of discovery.runnableFiles) {
      baselineCoverageByFile.set(
        filePath,
        getCoveragePctForFile(baselineCoverage.snapshot, options.cwd, filePath)
      );
    }
  }

  const candidates: CoverageCandidate[] = discovery.runnableFiles
    .slice()
    .sort((left, right) => left.localeCompare(right))
    .map((filePath) => ({
      filePath,
      baselineCoveragePct: baselineCoverageByFile.get(filePath) ?? 0
    }))
    .filter((candidate) => candidate.baselineCoveragePct < options.coverageTargetPct);

  const opportunisticTargetByPath = new Map<string, number>();
  if (candidates.length === 0) {
    const opportunisticCandidate = discovery.runnableFiles
      .slice()
      .sort((left, right) => left.localeCompare(right))
      .map((filePath) => ({
        filePath,
        baselineCoveragePct: baselineCoverageByFile.get(filePath) ?? 0
      }))
      .filter(
        (candidate) =>
          candidate.baselineCoveragePct <=
          OPPORTUNISTIC_CONVERGED_PCT + Number.EPSILON
      )
      .sort(
        (left, right) =>
          left.baselineCoveragePct - right.baselineCoveragePct ||
          left.filePath.localeCompare(right.filePath)
      )[0];

    if (!opportunisticCandidate) {
      process.stdout.write(
        `[done] all selected files are already at or above ${options.coverageTargetPct.toFixed(2)}% coverage and all files are above ${OPPORTUNISTIC_CONVERGED_PCT.toFixed(2)}% (treated as converged)\n`
      );
      return;
    }

    const opportunisticTarget = Math.min(
      100,
      opportunisticCandidate.baselineCoveragePct + options.minCoverageDelta
    );
    const opportunisticRelPath =
      path.relative(options.cwd, opportunisticCandidate.filePath) ||
      opportunisticCandidate.filePath;
    process.stdout.write(
      `[info] all selected files already meet ${options.coverageTargetPct.toFixed(2)}%; opportunistic increase on ${opportunisticRelPath} (${opportunisticCandidate.baselineCoveragePct.toFixed(2)}% -> >=${opportunisticTarget.toFixed(2)}%)\n`
    );

    candidates.push(opportunisticCandidate);
    opportunisticTargetByPath.set(opportunisticCandidate.filePath, opportunisticTarget);
  }

  if (opportunisticTargetByPath.size > 0) {
    process.stdout.write("[info] running opportunistic single-file coverage increase\n");
  } else {
    process.stdout.write(
      `[info] ${candidates.length} target file(s) below ${options.coverageTargetPct.toFixed(2)}% coverage\n`
    );
  }

  const failedFiles: string[] = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const relPath = path.relative(options.cwd, candidate.filePath) || candidate.filePath;
    process.stdout.write(
      `[${index + 1}/${candidates.length}] ${relPath} baseline ${candidate.baselineCoveragePct.toFixed(2)}%\n`
    );

    const candidateTargetPct =
      opportunisticTargetByPath.get(candidate.filePath) ?? options.coverageTargetPct;
    const candidateOptions =
      candidateTargetPct === options.coverageTargetPct
        ? options
        : { ...options, coverageTargetPct: candidateTargetPct };
    const initialCoverageFeedback =
      baselineFeedback.length > 0 ? { exitCode: "0", output: baselineFeedback } : null;

    const ok = await processCoverageCandidate(
      candidate,
      candidateOptions,
      scopeGuard,
      initialCoverageFeedback
    );
    if (!ok) {
      failedFiles.push(candidate.filePath);
      if (options.failFast) {
        break;
      }
      continue;
    }

    if (scopeGuard !== null) {
      const advanced = await advanceGitScopeGuardBaseline(scopeGuard);
      if (!advanced) {
        process.stderr.write(
          "[warn] failed to advance git scope baseline; disabling scope guard for remaining files\n"
        );
        scopeGuard = null;
      }
    }
  }

  if (failedFiles.length > 0) {
    process.stderr.write(`[done] failed files: ${failedFiles.length}\n`);
    for (const failedFile of failedFiles) {
      process.stderr.write(`  - ${path.relative(options.cwd, failedFile)}\n`);
    }
    process.exitCode = 1;
    return;
  }

  process.stdout.write("[done] coverage increase loop completed successfully\n");
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[fatal] ${message}\n`);
  process.exit(1);
});
