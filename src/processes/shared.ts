/**
 * Intent: Centralize shared process-layer helpers and re-exports for CLI loops.
 * Purpose: Provide common parsing, traversal, prompt-template, repo-root, and word-count utilities plus barrel exports from sharedGitScope/sharedProcessExecution/sharedPathFilters.
 * Mappings: env (TARGETS/EXT/IGNORE/REPO_ROOT/PROMPT_BASE_FILE) + paths/templates -> TraversalOptions/repo cwd/rendered prompt/word counts; imports from ./sharedGitScope and ./sharedProcessExecution expose git-scope and command-runner APIs.
 * Side effects: Reads filesystem metadata/content via node:fs (readFile, stat) to resolve git roots, prompt templates, and file text; no network I/O.
 */
import { promises as fs } from "node:fs";
import path from "node:path";

export {
  advanceGitScopeGuardBaseline,
  buildScopeAllowlistForAttempt,
  captureGitChangeSnapshot,
  commitGitPaths,
  createGitScopeGuard,
  detectGitChangesSinceSnapshot,
  detectUnauthorizedGitChanges,
  restoreGitChangesSinceSnapshot,
  restoreUnauthorizedGitChanges
} from "./sharedGitScope";
export type {
  GitChangeSnapshot,
  GitCommitResult,
  GitScopeGuard,
  ScopeAllowlistOptions
} from "./sharedGitScope";
export { isLikelyTestRelPath, normalizeRelPath } from "./sharedPathFilters";
export {
  runAgentCommand,
  runShellCommand,
  runShellCommandCapture
} from "./sharedProcessExecution";
export type {
  CapturedCommandOutput,
  RunAgentCommandOptions
} from "./sharedProcessExecution";

export const DEFAULT_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs"
];

export const DEFAULT_IGNORE_NAMES = ["node_modules", "dist", ".git"];

export interface TraversalOptions {
  targets: string[];
  extensions: string[];
  ignoreNames: string[];
}

export function splitCsv(value: string | undefined): string[] {
  return value ? value.split(",").map((item) => item.trim()).filter(Boolean) : [];
}

export function normalizeExtensions(values: string[]): string[] {
  return values.map((value) =>
    value.startsWith(".") ? value.toLowerCase() : `.${value.toLowerCase()}`
  );
}

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);

export function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback;
  }

  const normalized = value.toLowerCase();
  if (TRUE_VALUES.has(normalized)) {
    return true;
  }
  if (FALSE_VALUES.has(normalized)) {
    return false;
  }

  return fallback;
}

export function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = value ? Number.parseInt(value, 10) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveTraversalOptions(env: NodeJS.ProcessEnv): TraversalOptions {
  const targets = splitCsv(env.TARGETS);
  const extensions = normalizeExtensions(splitCsv(env.EXT));
  const ignoreNames = splitCsv(env.IGNORE);

  return {
    targets: targets.length > 0 ? targets : ["."],
    extensions: extensions.length > 0 ? extensions : DEFAULT_EXTENSIONS,
    ignoreNames: ignoreNames.length > 0 ? ignoreNames : DEFAULT_IGNORE_NAMES
  };
}

export async function readFileText(filePath: string): Promise<string> {
  return fs.readFile(filePath, "utf8");
}

export function getToolRoot(): string {
  return path.resolve(__dirname, "../..");
}

export async function findGitRoot(startDir: string): Promise<string | null> {
  for (let current = path.resolve(startDir); ; current = path.dirname(current)) {
    if (await fs.stat(path.join(current, ".git")).then(() => true, () => false)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
  }
}

export async function resolveRepoCwd(
  env: NodeJS.ProcessEnv,
  initialCwd: string
): Promise<string> {
  const repoHint = env.REPO_ROOT?.trim();
  if (repoHint) {
    const hintedPath = path.resolve(initialCwd, repoHint);
    const gitRoot = await findGitRoot(hintedPath);
    return gitRoot ?? hintedPath;
  }

  const gitRoot = await findGitRoot(initialCwd);
  return gitRoot ?? initialCwd;
}

export async function loadPromptTemplateFromFile(
  promptFilePath: string,
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<string> {
  const raw = await fs.readFile(promptFilePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const firstNonEmptyIndex = lines.findIndex((line) => line.trim() !== "");
  if (firstNonEmptyIndex === -1) {
    return raw;
  }
  const baseMatch = lines[firstNonEmptyIndex].match(/^<!--\s*base:\s*(.+?)\s*-->$/i);
  if (!baseMatch) {
    return raw;
  }

  const baseFromEnv = env.PROMPT_BASE_FILE?.trim();
  const basePath = baseFromEnv || baseMatch[1];
  lines.splice(firstNonEmptyIndex, lines[firstNonEmptyIndex + 1]?.trim() === "" ? 2 : 1);
  const body = lines.join("\n");
  const resolvedBasePath = path.isAbsolute(basePath)
    ? basePath
    : path.resolve(baseFromEnv ? cwd : path.dirname(promptFilePath), basePath);
  const base = await fs.readFile(resolvedBasePath, "utf8");

  const marker = "{{TASK_BODY}}";
  return base.includes(marker)
    ? base.replace(marker, body.trimStart())
    : `${base.trimEnd()}\n\n${body.trimStart()}`;
}

export function renderPromptTemplate(
  template: string,
  values: Record<string, string>
): string {
  return template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (full, rawToken: string) => {
    const value = values[rawToken];
    return value === undefined ? full : value;
  });
}

export function deterministicWordCount(content: string): number {
  const normalized = content.normalize("NFKC").replace(/\r\n/g, "\n");
  const words = normalized.match(/[A-Za-z0-9_]+/g);
  return words ? words.length : 0;
}

export async function countWordsInFile(filePath: string): Promise<number> {
  const content = await readFileText(filePath);
  return deterministicWordCount(content);
}
