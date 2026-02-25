/**
 * Intent: centralize environment-driven setup for the intent-headers gated loop.
 * Purpose: build a fully resolved `IntentHeadersGatedOptions` object for process startup.
 * Mappings: `env` -> repo/traversal/prompt/test settings via `resolveRepoCwd`, `resolveTraversalOptions`, and `loadPromptTemplateFromFile`.
 * Side effects: may call `process.chdir(repoCwd)` and reads a prompt template file from disk.
 */
import path from "node:path";
import {
  getToolRoot,
  loadPromptTemplateFromFile,
  parseBoolean,
  parsePositiveInt,
  resolveTraversalOptions,
  resolveRepoCwd
} from "./shared";

const DEFAULT_PROMPT_FILE = "prompts/intent-header.md";
const DEFAULT_TEST_CMD = "make test";
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASELINE_TESTS = false;

export interface IntentHeadersGatedOptions {
  cwd: string;
  targets: string[];
  extensions: string[];
  ignoreNames: string[];
  promptTemplate: string;
  agentCommand: string;
  testCommand: string;
  maxAttempts: number;
  failFast: boolean;
  dryRun: boolean;
  testOutputLimitChars: number;
  baselineTests: boolean;
  enforceScope: boolean;
}

export async function loadIntentHeadersGatedOptions(
  env: NodeJS.ProcessEnv
): Promise<IntentHeadersGatedOptions> {
  const initialCwd = process.cwd();
  const repoCwd = await resolveRepoCwd(env, initialCwd);
  if (repoCwd !== initialCwd) {
    process.chdir(repoCwd);
  }

  const traversal = resolveTraversalOptions(env);
  const cwd = process.cwd();
  const promptRaw = env.INTENT_PROMPT_FILE?.trim();
  const promptPath = promptRaw
    ? path.resolve(cwd, promptRaw)
    : path.resolve(getToolRoot(), DEFAULT_PROMPT_FILE);

  return {
    cwd,
    targets: traversal.targets,
    extensions: traversal.extensions,
    ignoreNames: traversal.ignoreNames,
    promptTemplate: await loadPromptTemplateFromFile(promptPath, cwd, env),
    agentCommand: env.AI_AGENT_CMD ?? "",
    testCommand: env.TEST_CMD ?? DEFAULT_TEST_CMD,
    maxAttempts: parsePositiveInt(env.INTENT_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS),
    failFast: parseBoolean(env.FAIL_FAST, true),
    dryRun: parseBoolean(env.PROCESS_DRY_RUN, false),
    testOutputLimitChars: parsePositiveInt(env.TEST_OUTPUT_LIMIT_CHARS, 20_000),
    baselineTests: parseBoolean(env.INTENT_BASELINE_TESTS, DEFAULT_BASELINE_TESTS),
    enforceScope: parseBoolean(env.ENFORCE_SCOPE, true)
  };
}
