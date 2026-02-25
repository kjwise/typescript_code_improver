/**
 * Intent: Run a bounded AI refactor loop that shrinks oversized production files safely.
 * Purpose: Finds non-test files over `WORD_LIMIT` and retries `runAgentCommand` edits until each file passes tests or reaches `REF_MAX_ATTEMPTS`.
 * Mappings: `process.env` + `discoverFilesWithReport(...)` results -> updated source files + `process.exitCode`; key deps: `discoverFilesWithReport`, `buildTemplateVars`, `runAgentCommand`, and git scope helpers in `./shared`.
 * Side effects: Changes process cwd, reads/writes repo files, runs shell/test commands, invokes an AI command, and logs to stdout/stderr.
 */
import path from "node:path";
import { discoverFilesWithReport } from "../discover";
import { processCandidate } from "./refactorWordLimitCandidate";
import { loadOptions } from "./refactorWordLimitOptions";
import { runPreRefactorDeadCodePass } from "./refactorWordLimitPrepass";
import { initializeScopeGuard } from "./refactorWordLimitScope";
import {
  createTestBaseline,
  detectTestDrift,
  hasTestDrift,
  printDriftDetails,
  restoreTestsToBaseline
} from "./refactorWordLimitTestState";
import { CandidateFile } from "./refactorWordLimitTypes";
import {
  advanceGitScopeGuardBaseline,
  countWordsInFile,
  GitScopeGuard
} from "./shared";

async function main(): Promise<void> {
  const options = await loadOptions(process.env);

  if (!options.dryRun && !options.agentCommand) {
    throw new Error(
      "AI_AGENT_CMD is required. Example: AI_AGENT_CMD='codex exec {prompt}'"
    );
  }
  if (options.autoCommitPerFile && !options.enforceScope) {
    throw new Error("AUTO_COMMIT_PER_FILE=1 requires ENFORCE_SCOPE=1");
  }

  const discovery = await discoverFilesWithReport({
    cwd: options.cwd,
    targets: options.targets,
    extensions: options.extensions,
    ignoreNames: options.ignoreNames,
    excludeTests: true
  });

  let scopeGuard: GitScopeGuard | null = await initializeScopeGuard(options);

  const prepassResult = await runPreRefactorDeadCodePass(
    options,
    discovery.runnableFiles,
    scopeGuard
  );
  if (!prepassResult.shouldContinue) {
    return;
  }
  scopeGuard = prepassResult.scopeGuard;

  const baseline = await createTestBaseline(discovery.skippedTestFiles);

  const candidates: CandidateFile[] = [];
  for (const filePath of discovery.runnableFiles) {
    const wordCount = await countWordsInFile(filePath);
    if (wordCount > options.wordLimit) {
      candidates.push({ filePath, wordCount });
    }
  }

  if (candidates.length === 0) {
    process.stdout.write(
      `[done] no files exceed WORD_LIMIT=${options.wordLimit} across ${discovery.runnableFiles.length} production file(s)\n`
    );
    return;
  }

  process.stdout.write(
    `[info] ${candidates.length} file(s) exceed WORD_LIMIT=${options.wordLimit}\n`
  );
  process.stdout.write(
    `[info] enforcing unchanged tests for ${baseline.contentsByPath.size} discovered test file(s)\n`
  );

  const failedFiles: string[] = [];
  for (const candidate of candidates) {
    const ok = await processCandidate(candidate, options, baseline, scopeGuard);
    if (!ok) {
      failedFiles.push(candidate.filePath);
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

  const finalDrift = await detectTestDrift(options, baseline);
  if (hasTestDrift(finalDrift)) {
    printDriftDetails(options.cwd, finalDrift);
    await restoreTestsToBaseline(baseline, finalDrift);
    process.stderr.write("[warn] test drift detected at end of run and restored\n");
    process.exitCode = 1;
  }

  if (failedFiles.length > 0) {
    process.stderr.write(`[done] failed files: ${failedFiles.length}\n`);
    for (const failedFile of failedFiles) {
      process.stderr.write(`  - ${path.relative(options.cwd, failedFile)}\n`);
    }
    process.exitCode = 1;
    return;
  }

  process.stdout.write(`[done] all oversized files processed successfully\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[fatal] ${message}\n`);
  process.exit(1);
});
