/*
 * Intent: Orchestrate per-file coverage-increase runs for production sources in the current repo.
 * Purpose: Load increase-coverage options, discover runnable files, compute baselines, and process low-coverage candidates in order.
 * Mappings: process.env + discovered files -> filtered CoverageCandidate[] -> processCoverageCandidate(...) outcomes; deps: discoverFilesWithReport, runCoverageSnapshot/getCoveragePctForFile, processCoverageCandidate.
 * Side effects: Writes progress/fatal logs to stdout/stderr, executes configured coverage command, interacts with git scope guard state, and sets process exit status.
 */
import path from "node:path";
import { discoverFilesWithReport } from "../discover";
import {
  getCoveragePctForFile,
  runCoverageSnapshot
} from "./increaseCoverageCoverage";
import { processCoverageCandidate } from "./increaseCoverageCandidate";
import { loadIncreaseCoverageOptions } from "./increaseCoverageOptions";
import { CoverageCandidate } from "./increaseCoverageTypes";
import { advanceGitScopeGuardBaseline, createGitScopeGuard } from "./shared";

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
      "[info] git scope guard enabled (only test-file edits are allowed)\n"
    );
  }

  let baselineCoverageByFile = new Map<string, number>();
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

  if (candidates.length === 0) {
    process.stdout.write(
      `[done] all selected files are already at or above ${options.coverageTargetPct.toFixed(2)}% coverage\n`
    );
    return;
  }

  process.stdout.write(
    `[info] ${candidates.length} target file(s) below ${options.coverageTargetPct.toFixed(2)}% coverage\n`
  );

  const failedFiles: string[] = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const relPath = path.relative(options.cwd, candidate.filePath) || candidate.filePath;
    process.stdout.write(
      `[${index + 1}/${candidates.length}] ${relPath} baseline ${candidate.baselineCoveragePct.toFixed(2)}%\n`
    );

    const ok = await processCoverageCandidate(candidate, options, scopeGuard);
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
