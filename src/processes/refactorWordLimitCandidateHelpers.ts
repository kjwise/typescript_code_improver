/**
 * Intent: Provide helper utilities for the per-file word-limit refactor loop.
 * Purpose: Build prompt/template data for candidate files and wrap dry-run/test command execution.
 * Mappings: `WordLimitPromptInput -> string` (`buildWordLimitPrompt`), `(wordCount, options, attempt) -> Record<string, string>` (`buildWordLimitExtraVars`); depends on `buildTemplateVars`, `runAgentCommand`, and `runShellCommandCapture`.
 * Side effects: Writes progress lines to `process.stdout` and executes subprocess commands in `options.cwd`.
 */
import { buildTemplateVars } from "../template";
import {
  renderPromptTemplate,
  runAgentCommand,
  runShellCommandCapture
} from "./shared";
import {
  CandidateFile,
  RefactorOptions
} from "./refactorWordLimitTypes";

interface WordLimitPromptInput {
  filePath: string;
  cwd: string;
  options: RefactorOptions;
  currentWordCount: number;
  attempt: number | string;
  testExitCode: string;
  testOutput: string;
}

export function buildWordLimitPrompt(input: WordLimitPromptInput): string {
  const vars = buildTemplateVars(input.filePath, input.cwd);
  return renderPromptTemplate(input.options.promptTemplate, {
    FILE_PATH: vars.path,
    FILE_RELPATH: vars.relpath,
    FILE_DIR: vars.dir,
    FILE_NAME: vars.name,
    FILE_STEM: vars.stem,
    FILE_EXT: vars.ext,
    WORD_LIMIT: String(input.options.wordLimit),
    CURRENT_WORD_COUNT: String(input.currentWordCount),
    ATTEMPT: String(input.attempt),
    MAX_ATTEMPTS: String(input.options.maxAttempts),
    TEST_CMD: input.options.testCommand,
    TEST_EXIT_CODE: input.testExitCode,
    TEST_OUTPUT: input.testOutput
  });
}

export function buildWordLimitExtraVars(
  currentWordCount: number,
  options: RefactorOptions,
  attempt: number | string
): Record<string, string> {
  return {
    word_count: String(currentWordCount),
    word_limit: String(options.wordLimit),
    attempt: String(attempt),
    max_attempts: String(options.maxAttempts)
  };
}

export async function runDryRunCandidate(
  candidate: CandidateFile,
  options: RefactorOptions,
  relPath: string
): Promise<void> {
  const prompt = buildWordLimitPrompt({
    filePath: candidate.filePath,
    cwd: options.cwd,
    options,
    currentWordCount: candidate.wordCount,
    attempt: 1,
    testExitCode: "",
    testOutput: ""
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
    extraVars: buildWordLimitExtraVars(candidate.wordCount, options, 1)
  });
}

export async function runTestsCapture(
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
