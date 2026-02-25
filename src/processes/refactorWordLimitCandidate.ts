import path from "node:path";
import { buildTemplateVars } from "../template";
import {
  buildScopeAllowlistForAttempt,
  captureGitChangeSnapshot,
  commitGitPaths,
  deterministicWordCount,
  detectGitChangesSinceSnapshot,
  detectUnauthorizedGitChanges,
  GitScopeGuard,
  renderPromptTemplate,
  runAgentCommand,
  runShellCommandCapture
} from "./shared";
import {
  captureSiblingScopeBaseline,
  detectNonTargetLineLossViolation,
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

async function runTestsCapture(
  options: RefactorOptions
): Promise<{ exitCode: number; output: string }> {
  process.stdout.write(`[tests] ${options.testCommand}\n`);
  const result = await runShellCommandCapture(
    options.testCommand,
    options.cwd,
    process.env,
    options.dryRun,
    options.testOutputLimitChars
  );
  return { exitCode: result.exitCode, output: result.combined };
}

export async function processCandidate(
  candidate: CandidateFile,
  options: RefactorOptions,
  baseline: TestBaseline,
  scopeGuard: GitScopeGuard | null
): Promise<boolean> {
  const relPath = path.relative(options.cwd, candidate.filePath) || candidate.filePath;

  if (options.dryRun) {
    const vars = buildTemplateVars(candidate.filePath, options.cwd);
    const prompt = renderPromptTemplate(options.promptTemplate, {
      FILE_PATH: vars.path,
      FILE_RELPATH: vars.relpath,
      FILE_DIR: vars.dir,
      FILE_NAME: vars.name,
      FILE_STEM: vars.stem,
      FILE_EXT: vars.ext,
      WORD_LIMIT: String(options.wordLimit),
      CURRENT_WORD_COUNT: String(candidate.wordCount),
      ATTEMPT: "1",
      MAX_ATTEMPTS: String(options.maxAttempts),
      TEST_CMD: options.testCommand,
      TEST_EXIT_CODE: "",
      TEST_OUTPUT: ""
    });

    process.stdout.write(
      `[dry-run] would refactor ${relPath} (${candidate.wordCount} -> <=${options.wordLimit})\n`
    );

    await runAgentCommand({
      commandTemplate: options.agentCommand || "echo {prompt}",
      cwd: options.cwd,
      filePath: candidate.filePath,
      prompt,
      dryRun: true,
      extraVars: {
        word_count: String(candidate.wordCount),
        word_limit: String(options.wordLimit),
        attempt: "1",
        max_attempts: String(options.maxAttempts)
      }
    });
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

    const vars = buildTemplateVars(candidate.filePath, options.cwd);
    const prompt = renderPromptTemplate(options.promptTemplate, {
      FILE_PATH: vars.path,
      FILE_RELPATH: vars.relpath,
      FILE_DIR: vars.dir,
      FILE_NAME: vars.name,
      FILE_STEM: vars.stem,
      FILE_EXT: vars.ext,
      WORD_LIMIT: String(options.wordLimit),
      CURRENT_WORD_COUNT: String(beforeCount),
      ATTEMPT: String(attempt),
      MAX_ATTEMPTS: String(options.maxAttempts),
      TEST_CMD: options.testCommand,
      TEST_EXIT_CODE: lastTestExitCode,
      TEST_OUTPUT: lastTestOutput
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
      extraVars: {
        word_count: String(beforeCount),
        word_limit: String(options.wordLimit),
        attempt: String(attempt),
        max_attempts: String(options.maxAttempts)
      }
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
      allowedRelPaths = await buildScopeAllowlistForAttempt(scopeGuard, {
        cwd: options.cwd,
        targetFilePath: candidate.filePath,
        extensions: options.extensions,
        allowAdditionalFiles: options.scopeAllowAdditionalFiles,
        maxAdditionalFiles: options.scopeMaxAdditionalFiles
      });
      if (allowedRelPaths === null) {
        process.stderr.write(
          "[warn] git scope check failed; preserving existing behavior for this attempt\n"
        );
      } else {
        const unauthorized = await detectUnauthorizedGitChanges(
          scopeGuard,
          allowedRelPaths
        );
        if (unauthorized === null) {
          process.stderr.write(
            "[warn] git scope check failed; preserving existing behavior for this attempt\n"
          );
        } else if (unauthorized.length > 0) {
          process.stderr.write(
            `[warn] scope violation: AI changed files outside target (${relPath}); restoring\n`
          );
          for (const unauthorizedPath of unauthorized) {
            process.stderr.write(`  unauthorized: ${unauthorizedPath}\n`);
          }
          lastTestExitCode = "scope-violation";
          lastTestOutput = ["Unauthorized file changes were reverted:", ...unauthorized].join(
            "\n"
          );
          await rollbackAttemptChanges(
            scopeGuard,
            attemptScopeSnapshot,
            candidate.filePath,
            beforeContent
          );
          continue;
        } else if (siblingScopeBaseline !== null) {
          const lineLossViolation = await detectNonTargetLineLossViolation(
            options,
            allowedRelPaths,
            targetRelPath,
            siblingScopeBaseline
          );
          if (lineLossViolation !== null) {
            process.stderr.write(
              `[warn] scope line-loss violation: non-target files lost ${lineLossViolation.totalLineLoss} line(s) (max ${lineLossViolation.maxAllowed}); restoring\n`
            );
            for (const loss of lineLossViolation.perFileLosses) {
              process.stderr.write(
                `  non-target line loss: ${loss.relPath} (-${loss.lineLoss})\n`
              );
            }
            lastTestExitCode = "scope-line-loss";
            lastTestOutput = [
              `Non-target files exceeded line-loss budget (${lineLossViolation.totalLineLoss} > ${lineLossViolation.maxAllowed}).`,
              ...lineLossViolation.perFileLosses.map(
                (loss) => `${loss.relPath}:-${loss.lineLoss}`
              )
            ].join("\n");
            await rollbackAttemptChanges(
              scopeGuard,
              attemptScopeSnapshot,
              candidate.filePath,
              beforeContent
            );
            continue;
          }
        }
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
      if (options.autoCommitPerFile && fileWasEdited) {
        if (scopeGuard === null || attemptScopeSnapshot === null) {
          process.stderr.write(
            `[warn] auto-commit requires git snapshot data; restoring ${relPath}\n`
          );
          await rollbackAttemptChanges(
            scopeGuard,
            attemptScopeSnapshot,
            candidate.filePath,
            beforeContent
          );
          return false;
        }

        const changedSinceSnapshot = await detectGitChangesSinceSnapshot(
          scopeGuard,
          attemptScopeSnapshot
        );
        if (changedSinceSnapshot === null) {
          process.stderr.write(
            `[warn] auto-commit failed to detect changed paths; restoring ${relPath}\n`
          );
          await rollbackAttemptChanges(
            scopeGuard,
            attemptScopeSnapshot,
            candidate.filePath,
            beforeContent
          );
          return false;
        }

        const allowedSet = new Set(
          (allowedRelPaths ?? [targetRelPath]).map((value) => normalizeRelPath(value))
        );
        const commitPaths = changedSinceSnapshot
          .map((value) => normalizeRelPath(value))
          .filter((value) => allowedSet.has(value));
        const unexpectedChangedPaths = changedSinceSnapshot.filter(
          (value) => !allowedSet.has(normalizeRelPath(value))
        );

        if (unexpectedChangedPaths.length > 0) {
          process.stderr.write(
            `[warn] auto-commit saw out-of-scope paths; restoring ${relPath}\n`
          );
          for (const unexpectedPath of unexpectedChangedPaths) {
            process.stderr.write(`  unexpected: ${unexpectedPath}\n`);
          }
          await rollbackAttemptChanges(
            scopeGuard,
            attemptScopeSnapshot,
            candidate.filePath,
            beforeContent
          );
          return false;
        }

        if (commitPaths.length === 0) {
          process.stderr.write(
            `[warn] auto-commit found no stageable paths for ${relPath}; restoring attempt\n`
          );
          await rollbackAttemptChanges(
            scopeGuard,
            attemptScopeSnapshot,
            candidate.filePath,
            beforeContent
          );
          return false;
        }

        const commitMessage = `refactor(word-limit): ${relPath} ${beforeCount}->${afterCount}`;
        const commitResult = await commitGitPaths(options.cwd, commitPaths, commitMessage);
        if (commitResult.exitCode !== 0) {
          process.stderr.write(
            `[warn] auto-commit failed for ${relPath}; restoring attempt\n`
          );
          if (commitResult.stdout.trim()) {
            process.stderr.write(`${commitResult.stdout.trim()}\n`);
          }
          if (commitResult.stderr.trim()) {
            process.stderr.write(`${commitResult.stderr.trim()}\n`);
          }
          await rollbackAttemptChanges(
            scopeGuard,
            attemptScopeSnapshot,
            candidate.filePath,
            beforeContent
          );
          return false;
        }
        process.stdout.write(`[commit] ${commitMessage}\n`);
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
