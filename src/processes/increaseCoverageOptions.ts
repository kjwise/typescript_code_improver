/**
 * Intent: Centralize normalization of increase-coverage process configuration from environment variables.
 * Purpose: Build a validated `IncreaseCoverageOptions` object for `loadIncreaseCoverageOptions`.
 * Mappings: `env` + defaults -> `{ cwd, targets, extensions, failFast, maxAttempts, coverage* }` (including coverage artifact allowlist paths) via `resolveTraversalOptions`, `resolveRepoCwd`, and `loadPromptTemplateFromFile`.
 * Side effects: May call `process.chdir(repoCwd)` and reads the prompt template file from disk.
 */
import path from "node:path";
import {
  getToolRoot,
  loadPromptTemplateFromFile,
  normalizeRelPath,
  parseBoolean,
  parsePositiveInt,
  resolveRepoCwd,
  resolveTraversalOptions,
  splitCsv
} from "./shared";
import { IncreaseCoverageOptions } from "./increaseCoverageTypes";

const DEFAULT_PROMPT_FILE = "prompts/increase-coverage.md";
const DEFAULT_COVERAGE_CMD = "node --test --experimental-test-coverage tests/*.test.js";
const DEFAULT_COVERAGE_SUMMARY_FILE = "coverage/coverage-summary.json";
const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_COVERAGE_TARGET_PCT = 80;
const DEFAULT_MIN_COVERAGE_DELTA = 0.1;
const DEFAULT_SCOPE_MAX_TEST_FILES = 12;
const DEFAULT_OUTPUT_LIMIT_CHARS = 20_000;

function parseBoundedFloat(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const parsed = value ? Number.parseFloat(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

export async function loadIncreaseCoverageOptions(
  env: NodeJS.ProcessEnv
): Promise<IncreaseCoverageOptions> {
  const initialCwd = process.cwd();
  const repoCwd = await resolveRepoCwd(env, initialCwd);
  if (repoCwd !== initialCwd) {
    process.chdir(repoCwd);
  }

  const traversal = resolveTraversalOptions(env);
  const cwd = process.cwd();
  const toolRoot = getToolRoot();
  const promptFileRaw = env.COVERAGE_PROMPT_FILE?.trim();
  const promptPath = promptFileRaw
    ? path.resolve(cwd, promptFileRaw)
    : path.resolve(toolRoot, DEFAULT_PROMPT_FILE);
  const promptTemplate = await loadPromptTemplateFromFile(promptPath, cwd, env);
  const coverageSummaryFileRaw = env.COVERAGE_SUMMARY_FILE?.trim();
  const coverageSummaryFile = path.resolve(
    cwd,
    coverageSummaryFileRaw || DEFAULT_COVERAGE_SUMMARY_FILE
  );
  const coverageScopeAllowFiles = new Set<string>();
  coverageScopeAllowFiles.add(
    normalizeRelPath(path.relative(cwd, coverageSummaryFile) || coverageSummaryFile)
  );
  for (const rawPath of splitCsv(env.COV_SCOPE_ALLOW_FILES)) {
    const resolvedPath = path.resolve(cwd, rawPath);
    coverageScopeAllowFiles.add(
      normalizeRelPath(path.relative(cwd, resolvedPath) || resolvedPath)
    );
  }

  return {
    cwd,
    targets: traversal.targets,
    extensions: traversal.extensions,
    ignoreNames: traversal.ignoreNames,
    failFast: parseBoolean(env.FAIL_FAST, false),
    maxAttempts: parsePositiveInt(env.COV_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS),
    coverageCommand: env.COVERAGE_CMD?.trim() || DEFAULT_COVERAGE_CMD,
    coverageSummaryFile,
    coverageScopeAllowFiles: Array.from(coverageScopeAllowFiles).sort((a, b) =>
      a.localeCompare(b)
    ),
    coverageTargetPct: parseBoundedFloat(
      env.COVERAGE_TARGET_PCT,
      DEFAULT_COVERAGE_TARGET_PCT,
      0,
      100
    ),
    minCoverageDelta: parseBoundedFloat(
      env.COVERAGE_MIN_DELTA,
      DEFAULT_MIN_COVERAGE_DELTA,
      0,
      100
    ),
    promptTemplate,
    agentCommand: env.AI_AGENT_CMD ?? "",
    dryRun: parseBoolean(env.PROCESS_DRY_RUN, false),
    coverageOutputLimitChars: parsePositiveInt(
      env.COVERAGE_OUTPUT_LIMIT_CHARS ?? env.TEST_OUTPUT_LIMIT_CHARS,
      DEFAULT_OUTPUT_LIMIT_CHARS
    ),
    enforceScope: parseBoolean(env.ENFORCE_SCOPE, true),
    scopeMaxTestFiles: parsePositiveInt(
      env.COV_SCOPE_MAX_TEST_FILES,
      DEFAULT_SCOPE_MAX_TEST_FILES
    )
  };
}
