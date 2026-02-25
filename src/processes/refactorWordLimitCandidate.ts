/**
 * Intent: Execute one guarded word-limit refactor loop for a single candidate source file.
 * Purpose: Repeats AI-assisted edits until the file meets `options.wordLimit` and validation gates pass, or attempts are exhausted.
 * Mappings: (`CandidateFile`, `RefactorOptions`, `TestBaseline`, `GitScopeGuard|null`) -> `Promise<boolean>` via `processCandidate`; key deps: `runAgentCommand`, `runTestsCapture`, and `validateScopeChanges`.
 * Side effects: Reads/writes candidate file content, may rollback git-scoped edits, restores test drift, runs external commands, and logs status to stdout/stderr.
 */
import path from "node:path";
import {
  captureGitChangeSnapshot,
  deterministicWordCount,
  GitScopeGuard,
  runAgentCommand
} from "./shared";
import {
  captureSiblingScopeBaseline,
  normalizeRelPath,
  rollbackAttemptChanges,
  safeReadFile,
  restoreFileIfChanged
} from "./refactorWordLimitFileState";
import {
  detectTestDrift,
  hasTestDrift,
  printDriftDetails,
  restoreTestsToBaseline
} from "./refactorWordLimitTestState";
import {
  CandidateFile,
  RefactorOptions,
  TestBaseline
} from "./refactorWordLimitTypes";
import {
  buildWordLimitExtraVars,
  buildWordLimitPrompt,
  runDryRunCandidate,
  runTestsCapture
} from "./refactorWordLimitCandidateHelpers";
import { maybeAutoCommitAttempt } from "./refactorWordLimitCandidateAutoCommit";
import { validateScopeChanges } from "./refactorWordLimitCandidateScope";

export async function processCandidate(
  candidate: CandidateFile,
  options: RefactorOptions,
  baseline: TestBaseline,
  scopeGuard: GitScopeGuard | null
): Promise<boolean> {
  const relPath = path.relative(options.cwd, candidate.filePath) || candidate.filePath;

  if (options.dryRun) {
    await runDryRunCandidate(candidate, options, relPath);
    return true;
  }

  const initialContent = await safeReadFile(candidate.filePath);
  if (initialContent === null) {
    process.stderr.write(`[fail] target file missing or unreadable: ${relPath}\n`);
    return false;
  }
  let bestKnownGoodContent = initialContent;
  const targetRelPath = normalizeRelPath(path.relative(options.cwd, candidate.filePath));
  const siblingScopeBaseline =
    scopeGuard !== null && options.scopeAllowAdditionalFiles
      ? await captureSiblingScopeBaseline(options, candidate.filePath)
      : null;

  let lastTestExitCode = "";
  let lastTestOutput = "";
  for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
    const beforeContent = await safeReadFile(candidate.filePath);
    if (beforeContent === null) {
      process.stderr.write(`[fail] target file missing or unreadable: ${relPath}\n`);
      await restoreFileIfChanged(candidate.filePath, bestKnownGoodContent);
      return false;
    }
    const beforeCount = deterministicWordCount(beforeContent);
    if (beforeCount <= options.wordLimit) {
      process.stdout.write(`[ok] ${relPath} already <= ${options.wordLimit} words\n`);
      bestKnownGoodContent = beforeContent;
      return true;
    }
    const attemptScopeSnapshot =
      scopeGuard === null ? null : await captureGitChangeSnapshot(scopeGuard);
    if (scopeGuard !== null && attemptScopeSnapshot === null) {
      process.stderr.write(
        "[warn] git scope snapshot failed; rollback will be target-file only for this attempt\n"
      );
    }

    const prompt = buildWordLimitPrompt({
      filePath: candidate.filePath,
      cwd: options.cwd,
      options,
      currentWordCount: beforeCount,
      attempt,
      testExitCode: lastTestExitCode,
      testOutput: lastTestOutput
    });

    process.stdout.write(
      `[refactor] ${relPath} attempt ${attempt}/${options.maxAttempts} (${beforeCount} words)\n`
    );

    const agentExitCode = await runAgentCommand({
      commandTemplate: options.agentCommand,
      cwd: options.cwd,
      filePath: candidate.filePath,
      prompt,
      dryRun: false,
      extraVars: buildWordLimitExtraVars(beforeCount, options, attempt)
    });

    if (agentExitCode !== 0) {
      process.stderr.write(`[warn] AI command failed with exit code ${agentExitCode}\n`);
      lastTestExitCode = `agent-${agentExitCode}`;
      lastTestOutput = "AI command failed before validation checks.";
      await rollbackAttemptChanges(
        scopeGuard,
        attemptScopeSnapshot,
        candidate.filePath,
        beforeContent
      );
      continue;
    }

    let allowedRelPaths: string[] | null = null;
    if (scopeGuard !== null) {
      const scopeValidation = await validateScopeChanges({
        scopeGuard,
        options,
        targetFilePath: candidate.filePath,
        relPath,
        targetRelPath,
        siblingScopeBaseline
      });
      allowedRelPaths = scopeValidation.allowedRelPaths;
      if (scopeValidation.violation !== null) {
        lastTestExitCode = scopeValidation.violation.exitCode;
        lastTestOutput = scopeValidation.violation.output;
        await rollbackAttemptChanges(
          scopeGuard,
          attemptScopeSnapshot,
          candidate.filePath,
          beforeContent
        );
        continue;
      }
    }

    const afterContent = await safeReadFile(candidate.filePath);
    if (afterContent === null) {
      process.stderr.write(`[warn] target file became unreadable after edit: ${relPath}\n`);
      lastTestExitCode = "unreadable";
      lastTestOutput = "Target file became unreadable after edit.";
      await rollbackAttemptChanges(
        scopeGuard,
        attemptScopeSnapshot,
        candidate.filePath,
        beforeContent
      );
      continue;
    }
    const afterCount = deterministicWordCount(afterContent);
    const fileWasEdited = afterContent !== beforeContent;

    const drift = await detectTestDrift(options, baseline);
    if (hasTestDrift(drift)) {
      printDriftDetails(options.cwd, drift);
      await restoreTestsToBaseline(baseline, drift);
      lastTestExitCode = "test-drift";
      lastTestOutput = "AI modified test files; baseline was restored.";
      await rollbackAttemptChanges(
        scopeGuard,
        attemptScopeSnapshot,
        candidate.filePath,
        beforeContent
      );
      continue;
    }

    if (fileWasEdited) {
      const tests = await runTestsCapture(options);
      if (tests.exitCode !== 0) {
        process.stderr.write(
          `[warn] tests failed after editing ${relPath} (exit ${tests.exitCode})\n`
        );
        lastTestExitCode = String(tests.exitCode);
        lastTestOutput = tests.output;
        await rollbackAttemptChanges(
          scopeGuard,
          attemptScopeSnapshot,
          candidate.filePath,
          beforeContent
        );
        continue;
      }
    } else {
      process.stdout.write(`[info] no edit produced for ${relPath}\n`);
    }

    bestKnownGoodContent = afterContent;

    if (afterCount <= options.wordLimit) {
      const autoCommitOk = await maybeAutoCommitAttempt({
        options,
        scopeGuard,
        attemptScopeSnapshot,
        targetFilePath: candidate.filePath,
        beforeContent,
        relPath,
        beforeCount,
        afterCount,
        allowedRelPaths,
        targetRelPath,
        fileWasEdited
      });
      if (!autoCommitOk) {
        return false;
      }

      process.stdout.write(`[ok] ${relPath} reduced to ${afterCount} words\n`);
      return true;
    }

    process.stdout.write(
      `[retry] ${relPath} is ${afterCount} words (target <= ${options.wordLimit})\n`
    );
  }

  process.stderr.write(
    `[fail] ${relPath} still exceeds ${options.wordLimit} words after ${options.maxAttempts} attempts\n`
  );
  await restoreFileIfChanged(candidate.filePath, bestKnownGoodContent);
  return false;
}
