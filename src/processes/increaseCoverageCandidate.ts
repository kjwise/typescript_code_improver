/**
 * Intent: Orchestrate per-file coverage-improvement attempts for a single candidate.
 * Purpose: Runs an AI edit loop and accepts only test-scoped changes (plus configured coverage artifacts) that raise file coverage toward target thresholds.
 * Mappings: (`CoverageCandidate`, `IncreaseCoverageOptions`, `GitScopeGuard|null`) -> `Promise<boolean>` via `processCoverageCandidate`.
 * Mappings: Uses `runAgentCommand`/`buildCoveragePrompt`, `runCoverageSnapshot`/`getCoveragePctForFile`, and git snapshot helpers from `./shared`.
 * Side effects: Writes progress/warnings to stdout/stderr, executes external commands, and may rollback git-scoped changes.
 */
import path from "node:path";
import {
  captureGitChangeSnapshot,
  detectGitChangesSinceSnapshot,
  GitScopeGuard,
  isLikelyTestRelPath,
  normalizeRelPath,
  runAgentCommand
} from "./shared";
import {
  hasCoverageEntryForFile,
  getCoveragePctForFile,
  runCoverageSnapshot
} from "./increaseCoverageCoverage";
import {
  buildCoverageExtraVars,
  buildCoveragePrompt,
  formatPct,
  rollbackAttempt,
  toFeedbackSummary
} from "./increaseCoverageCandidateHelpers";
import {
  CoverageCandidate,
  IncreaseCoverageOptions
} from "./increaseCoverageTypes";

interface CoverageFeedbackContext {
  exitCode: string;
  output: string;
}

export async function processCoverageCandidate(
  candidate: CoverageCandidate,
  options: IncreaseCoverageOptions,
  scopeGuard: GitScopeGuard | null,
  initialCoverageFeedback: CoverageFeedbackContext | null = null
): Promise<boolean> {
  const relPath = path.relative(options.cwd, candidate.filePath) || candidate.filePath;
  const allowedArtifactPaths = new Set(
    options.coverageScopeAllowFiles.map((value) => normalizeRelPath(value))
  );
  let currentCoverage = candidate.baselineCoveragePct;
  let lastCoverageExitCode = initialCoverageFeedback?.exitCode ?? "";
  let lastCoverageOutput = initialCoverageFeedback?.output ?? "";

  if (options.dryRun) {
    const prompt = buildCoveragePrompt({
      filePath: candidate.filePath,
      cwd: options.cwd,
      options,
      attempt: 1,
      currentCoverage,
      coverageExitCode: "",
      coverageOutput: ""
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
      extraVars: buildCoverageExtraVars(currentCoverage, options, 1)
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

    const prompt = buildCoveragePrompt({
      filePath: candidate.filePath,
      cwd: options.cwd,
      options,
      attempt,
      currentCoverage,
      coverageExitCode: lastCoverageExitCode,
      coverageOutput: lastCoverageOutput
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
      extraVars: buildCoverageExtraVars(currentCoverage, options, attempt)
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

    const unauthorizedPaths = touchedPaths.filter(
      (changedPath) =>
        !isLikelyTestRelPath(changedPath) && !allowedArtifactPaths.has(changedPath)
    );
    if (unauthorizedPaths.length > 0) {
      process.stderr.write(
        `[warn] scope violation: files outside test/artifact allowlist changed while increasing coverage for ${relPath}; restoring\n`
      );
      for (const changedPath of unauthorizedPaths) {
        process.stderr.write(`  non-test change: ${changedPath}\n`);
      }
      await rollbackAttempt(scopeGuard, attemptSnapshot);
      lastCoverageExitCode = "scope-violation";
      lastCoverageOutput = [
        "Out-of-scope file changes were reverted:",
        ...unauthorizedPaths
      ].join("\n");
      continue;
    }

    const touchedTestPaths = touchedPaths.filter((changedPath) =>
      isLikelyTestRelPath(changedPath)
    );
    if (touchedTestPaths.length === 0) {
      process.stderr.write(
        `[warn] scope violation: no test files changed for ${relPath}; restoring\n`
      );
      await rollbackAttempt(scopeGuard, attemptSnapshot);
      lastCoverageExitCode = "scope-no-test-edit";
      lastCoverageOutput = "No test files were edited; attempt was reverted.";
      continue;
    }

    if (touchedTestPaths.length > options.scopeMaxTestFiles) {
      process.stderr.write(
        `[warn] scope violation: touched ${touchedTestPaths.length} test file(s), max ${options.scopeMaxTestFiles}; restoring\n`
      );
      await rollbackAttempt(scopeGuard, attemptSnapshot);
      lastCoverageExitCode = "scope-test-file-budget";
      lastCoverageOutput =
        `Edited ${touchedTestPaths.length} test files, max allowed is ${options.scopeMaxTestFiles}.`;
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

    if (
      !hasCoverageEntryForFile(coverageRun.snapshot, options.cwd, candidate.filePath)
    ) {
      process.stderr.write(
        `[warn] coverage summary is missing ${relPath}; restoring attempt\n`
      );
      await rollbackAttempt(scopeGuard, attemptSnapshot);
      lastCoverageExitCode = "coverage-missing-entry";
      lastCoverageOutput =
        `Coverage summary did not include ${relPath}. Ensure COVERAGE_SUMMARY_FILE contains per-file entries for this source.`;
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

    const previousCoverage = currentCoverage;
    currentCoverage = nextCoverage;
    lastCoverageExitCode = "0";
    lastCoverageOutput = [
      toFeedbackSummary(previousCoverage, currentCoverage, options.minCoverageDelta),
      `Target lines coverage: ${formatPct(options.coverageTargetPct)}%`
    ].join("\n");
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
