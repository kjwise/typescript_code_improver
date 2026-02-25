import path from "node:path";
import { buildTemplateVars } from "../template";
import {
  captureGitChangeSnapshot,
  detectGitChangesSinceSnapshot,
  GitScopeGuard,
  isLikelyTestRelPath,
  normalizeRelPath,
  renderPromptTemplate,
  restoreGitChangesSinceSnapshot,
  runAgentCommand
} from "./shared";
import {
  getCoveragePctForFile,
  runCoverageSnapshot
} from "./increaseCoverageCoverage";
import {
  CoverageCandidate,
  IncreaseCoverageOptions
} from "./increaseCoverageTypes";

function formatPct(value: number): string {
  return value.toFixed(2);
}

function toFeedbackSummary(
  previousCoverage: number,
  nextCoverage: number,
  minDelta: number
): string {
  return [
    `Previous lines coverage: ${formatPct(previousCoverage)}%`,
    `Current lines coverage: ${formatPct(nextCoverage)}%`,
    `Required minimum increase: ${formatPct(minDelta)}%`
  ].join("\n");
}

async function rollbackAttempt(
  scopeGuard: GitScopeGuard | null,
  snapshot: Set<string> | null
): Promise<boolean> {
  if (scopeGuard === null || snapshot === null) {
    return false;
  }
  const restored = await restoreGitChangesSinceSnapshot(scopeGuard, snapshot);
  return restored !== null;
}

export async function processCoverageCandidate(
  candidate: CoverageCandidate,
  options: IncreaseCoverageOptions,
  scopeGuard: GitScopeGuard | null
): Promise<boolean> {
  const relPath = path.relative(options.cwd, candidate.filePath) || candidate.filePath;
  let currentCoverage = candidate.baselineCoveragePct;
  let lastCoverageExitCode = "";
  let lastCoverageOutput = "";

  if (options.dryRun) {
    const vars = buildTemplateVars(candidate.filePath, options.cwd);
    const prompt = renderPromptTemplate(options.promptTemplate, {
      FILE_PATH: vars.path,
      FILE_RELPATH: vars.relpath,
      FILE_DIR: vars.dir,
      FILE_NAME: vars.name,
      FILE_STEM: vars.stem,
      FILE_EXT: vars.ext,
      ATTEMPT: "1",
      MAX_ATTEMPTS: String(options.maxAttempts),
      COVERAGE_CMD: options.coverageCommand,
      COVERAGE_SUMMARY_FILE: options.coverageSummaryFile,
      CURRENT_COVERAGE_PCT: formatPct(currentCoverage),
      TARGET_COVERAGE_PCT: formatPct(options.coverageTargetPct),
      MIN_COVERAGE_DELTA: formatPct(options.minCoverageDelta),
      COVERAGE_EXIT_CODE: "",
      COVERAGE_OUTPUT: ""
    });

    process.stdout.write(
      `[dry-run] would increase coverage for ${relPath} (${formatPct(currentCoverage)}% -> >=${formatPct(options.coverageTargetPct)}%)\n`
    );
    await runAgentCommand({
      commandTemplate: options.agentCommand || "echo {prompt}",
      cwd: options.cwd,
      filePath: candidate.filePath,
      prompt,
      dryRun: true,
      extraVars: {
        current_coverage_pct: formatPct(currentCoverage),
        target_coverage_pct: formatPct(options.coverageTargetPct),
        min_coverage_delta: formatPct(options.minCoverageDelta),
        attempt: "1",
        max_attempts: String(options.maxAttempts)
      }
    });
    return true;
  }

  for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
    if (currentCoverage >= options.coverageTargetPct) {
      process.stdout.write(
        `[ok] ${relPath} already at ${formatPct(currentCoverage)}% (target ${formatPct(options.coverageTargetPct)}%)\n`
      );
      return true;
    }

    const attemptSnapshot =
      scopeGuard === null ? null : await captureGitChangeSnapshot(scopeGuard);
    if (scopeGuard !== null && attemptSnapshot === null) {
      process.stderr.write(
        `[warn] could not capture git scope snapshot for ${relPath}; aborting this file\n`
      );
      return false;
    }

    const vars = buildTemplateVars(candidate.filePath, options.cwd);
    const prompt = renderPromptTemplate(options.promptTemplate, {
      FILE_PATH: vars.path,
      FILE_RELPATH: vars.relpath,
      FILE_DIR: vars.dir,
      FILE_NAME: vars.name,
      FILE_STEM: vars.stem,
      FILE_EXT: vars.ext,
      ATTEMPT: String(attempt),
      MAX_ATTEMPTS: String(options.maxAttempts),
      COVERAGE_CMD: options.coverageCommand,
      COVERAGE_SUMMARY_FILE: options.coverageSummaryFile,
      CURRENT_COVERAGE_PCT: formatPct(currentCoverage),
      TARGET_COVERAGE_PCT: formatPct(options.coverageTargetPct),
      MIN_COVERAGE_DELTA: formatPct(options.minCoverageDelta),
      COVERAGE_EXIT_CODE: lastCoverageExitCode,
      COVERAGE_OUTPUT: lastCoverageOutput
    });

    process.stdout.write(
      `[coverage] ${relPath} attempt ${attempt}/${options.maxAttempts} (${formatPct(currentCoverage)}%)\n`
    );

    const agentExitCode = await runAgentCommand({
      commandTemplate: options.agentCommand,
      cwd: options.cwd,
      filePath: candidate.filePath,
      prompt,
      dryRun: false,
      extraVars: {
        current_coverage_pct: formatPct(currentCoverage),
        target_coverage_pct: formatPct(options.coverageTargetPct),
        min_coverage_delta: formatPct(options.minCoverageDelta),
        attempt: String(attempt),
        max_attempts: String(options.maxAttempts)
      }
    });
    if (agentExitCode !== 0) {
      process.stderr.write(`[warn] AI command failed with exit code ${agentExitCode}\n`);
      lastCoverageExitCode = `agent-${agentExitCode}`;
      lastCoverageOutput = "AI command failed before coverage validation.";
      await rollbackAttempt(scopeGuard, attemptSnapshot);
      continue;
    }

    const changedPaths =
      scopeGuard === null || attemptSnapshot === null
        ? []
        : await detectGitChangesSinceSnapshot(scopeGuard, attemptSnapshot);
    if (scopeGuard !== null && attemptSnapshot !== null && changedPaths === null) {
      process.stderr.write(
        `[warn] could not detect changed paths for ${relPath}; reverting attempt\n`
      );
      await rollbackAttempt(scopeGuard, attemptSnapshot);
      lastCoverageExitCode = "scope-detect-failed";
      lastCoverageOutput = "Failed to detect changed files for this attempt.";
      continue;
    }

    const touchedPaths = (changedPaths ?? []).map((value) => normalizeRelPath(value));
    if (touchedPaths.length === 0) {
      process.stdout.write(`[info] no edit produced for ${relPath}\n`);
      lastCoverageExitCode = "no-edit";
      lastCoverageOutput = "AI produced no file changes.";
      continue;
    }

    const nonTestPaths = touchedPaths.filter((changedPath) => !isLikelyTestRelPath(changedPath));
    if (nonTestPaths.length > 0) {
      process.stderr.write(
        `[warn] scope violation: non-test files changed while increasing coverage for ${relPath}; restoring\n`
      );
      for (const changedPath of nonTestPaths) {
        process.stderr.write(`  non-test change: ${changedPath}\n`);
      }
      await rollbackAttempt(scopeGuard, attemptSnapshot);
      lastCoverageExitCode = "scope-violation";
      lastCoverageOutput = ["Non-test file changes were reverted:", ...nonTestPaths].join(
        "\n"
      );
      continue;
    }

    if (touchedPaths.length > options.scopeMaxTestFiles) {
      process.stderr.write(
        `[warn] scope violation: touched ${touchedPaths.length} test file(s), max ${options.scopeMaxTestFiles}; restoring\n`
      );
      await rollbackAttempt(scopeGuard, attemptSnapshot);
      lastCoverageExitCode = "scope-test-file-budget";
      lastCoverageOutput =
        `Edited ${touchedPaths.length} test files, max allowed is ${options.scopeMaxTestFiles}.`;
      continue;
    }

    const coverageRun = await runCoverageSnapshot(options);
    if (coverageRun.exitCode !== 0 || coverageRun.snapshot === null) {
      process.stderr.write(
        `[warn] coverage command failed after editing tests for ${relPath}; restoring attempt\n`
      );
      await rollbackAttempt(scopeGuard, attemptSnapshot);
      lastCoverageExitCode = String(coverageRun.exitCode);
      lastCoverageOutput = coverageRun.output;
      continue;
    }

    const nextCoverage = getCoveragePctForFile(
      coverageRun.snapshot,
      options.cwd,
      candidate.filePath
    );
    const increase = nextCoverage - currentCoverage;
    if (increase + Number.EPSILON < options.minCoverageDelta) {
      process.stderr.write(
        `[warn] coverage increase too small for ${relPath}: ${formatPct(currentCoverage)}% -> ${formatPct(nextCoverage)}% (min +${formatPct(options.minCoverageDelta)}%)\n`
      );
      await rollbackAttempt(scopeGuard, attemptSnapshot);
      lastCoverageExitCode = "coverage-no-improve";
      lastCoverageOutput = toFeedbackSummary(
        currentCoverage,
        nextCoverage,
        options.minCoverageDelta
      );
      continue;
    }

    currentCoverage = nextCoverage;
    lastCoverageExitCode = "0";
    lastCoverageOutput = coverageRun.output;
    if (currentCoverage >= options.coverageTargetPct) {
      process.stdout.write(
        `[ok] ${relPath} coverage increased to ${formatPct(currentCoverage)}% (target ${formatPct(options.coverageTargetPct)}%)\n`
      );
      return true;
    }
    process.stdout.write(
      `[retry] ${relPath} coverage is ${formatPct(currentCoverage)}% (target ${formatPct(options.coverageTargetPct)}%)\n`
    );
  }

  process.stderr.write(
    `[fail] ${relPath} stayed below ${formatPct(options.coverageTargetPct)}% after ${options.maxAttempts} attempts\n`
  );
  return false;
}
