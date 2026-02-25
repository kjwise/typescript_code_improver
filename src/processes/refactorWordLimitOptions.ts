/**
 * Intent: Centralize construction of `RefactorOptions` for the refactor-word-limit process.
 * Purpose: Resolve repo/traversal context and normalize environment configuration in `loadOptions`.
 * Mappings: `NodeJS.ProcessEnv` -> `RefactorOptions` via `resolveRepoCwd`, `resolveTraversalOptions`, and `loadPromptTemplateFromFile`.
 * Side effects: May call `process.chdir(repoCwd)` and reads a prompt template file from disk.
 */
import path from "node:path";
import {
  getToolRoot,
  loadPromptTemplateFromFile,
  parseBoolean,
  parsePositiveInt,
  resolveRepoCwd,
  resolveTraversalOptions
} from "./shared";
import { parsePreRefactorDeadCodeMode } from "./refactorWordLimitDeadCode";
import { RefactorOptions } from "./refactorWordLimitTypes";

const DEFAULT_PROMPT_FILE = "prompts/refactor-word-limit.md";
const DEFAULT_TEST_CMD = "make test";
const DEFAULT_WORD_LIMIT = 600;
const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_SCOPE_MAX_NON_TARGET_LINE_LOSS = 30;

export async function loadOptions(env: NodeJS.ProcessEnv): Promise<RefactorOptions> {
  const initialCwd = process.cwd();
  const repoCwd = await resolveRepoCwd(env, initialCwd);
  if (repoCwd !== initialCwd) {
    process.chdir(repoCwd);
  }

  const traversal = resolveTraversalOptions(env);
  const cwd = process.cwd();
  const wordLimit = parsePositiveInt(env.WORD_LIMIT, DEFAULT_WORD_LIMIT);
  const maxAttempts = parsePositiveInt(env.REF_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS);
  const testOutputLimitChars = parsePositiveInt(env.TEST_OUTPUT_LIMIT_CHARS, 20_000);

  const toolRoot = getToolRoot();
  const promptFileRaw = env.REFACTOR_PROMPT_FILE?.trim();
  const promptPath = promptFileRaw
    ? path.resolve(cwd, promptFileRaw)
    : path.resolve(toolRoot, DEFAULT_PROMPT_FILE);

  const promptTemplate = await loadPromptTemplateFromFile(promptPath, cwd, env);
  const autoCommitPerFile = parseBoolean(env.AUTO_COMMIT_PER_FILE, false);
  const enforceScope = parseBoolean(env.ENFORCE_SCOPE, true);

  return {
    cwd,
    targets: traversal.targets,
    extensions: traversal.extensions,
    ignoreNames: traversal.ignoreNames,
    wordLimit,
    maxAttempts,
    testCommand: env.TEST_CMD ?? DEFAULT_TEST_CMD,
    promptTemplate,
    agentCommand: env.AI_AGENT_CMD ?? "",
    dryRun: parseBoolean(env.PROCESS_DRY_RUN, false),
    testOutputLimitChars,
    enforceScope,
    scopeAllowAdditionalFiles: parseBoolean(env.SCOPE_ALLOW_ADDITIONAL_FILES, false),
    scopeMaxAdditionalFiles: parsePositiveInt(env.SCOPE_MAX_ADDITIONAL_FILES, 3),
    scopeMaxNonTargetLineLoss: parsePositiveInt(
      env.SCOPE_MAX_NON_TARGET_LINE_LOSS,
      DEFAULT_SCOPE_MAX_NON_TARGET_LINE_LOSS
    ),
    autoCommitPerFile,
    preRefactorDeadCodeMode: parsePreRefactorDeadCodeMode(env.PRE_REFACTOR_DEAD_CODE)
  };
}
