import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  buildProcessEnv,
  buildTemplateVars,
  renderCommandTemplate
} from "../template";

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

function normalizeRelPath(filePath: string): string {
  return filePath.replaceAll(path.sep, "/");
}

const TEST_SEGMENT = /(^|\/)(?:__snapshots__|__tests__|cypress|e2e|specs?|tests?)(?=\/|$)/i;
const TEST_FILE = /(?:\.(?:test|spec|e2e|cy)|(?:^|[._-])(?:test|spec|e2e|cy))\.[^.]+$/i;

export function isLikelyTestRelPath(relPath: string): boolean {
  const normalized = normalizeRelPath(relPath);
  return TEST_SEGMENT.test(normalized) || TEST_FILE.test(path.posix.basename(normalized));
}

interface SilentCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface CommandCaptureOptions {
  cwd: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  shell?: boolean;
  inheritOutput?: boolean;
  limit?: number;
}

function appendLimited(value: string, chunk: string, limit: number | undefined): string {
  const next = value + chunk;
  return limit !== undefined && next.length > limit ? next.slice(next.length - limit) : next;
}

async function runCommandCapture(
  command: string,
  options: CommandCaptureOptions
): Promise<SilentCommandResult> {
  const { cwd, args, env, shell, inheritOutput, limit } = options;
  return new Promise((resolve) => {
    const stdio: ["ignore" | "inherit", "pipe", "pipe"] = [
      inheritOutput ? "inherit" : "ignore",
      "pipe",
      "pipe"
    ];
    const child = args
      ? spawn(command, args, { cwd, env, shell, stdio })
      : spawn(command, { cwd, env, shell, stdio });

    let stdout = "";
    let stderr = "";

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (inheritOutput) {
        process.stdout.write(text);
      }
      stdout = appendLimited(stdout, text, limit);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (inheritOutput) {
        process.stderr.write(text);
      }
      stderr = appendLimited(stderr, text, limit);
    });

    child.on("error", () => resolve({ exitCode: 1, stdout, stderr }));
    child.on("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
  });
}

async function runGitCommandSilent(
  cwd: string,
  args: string[]
): Promise<SilentCommandResult> {
  return runCommandCapture("git", { cwd, args });
}

async function captureGitChangedPaths(cwd: string): Promise<Set<string> | null> {
  const result = await runGitCommandSilent(cwd, [
    "-c",
    "core.quotepath=false",
    "status",
    "--porcelain",
    "--untracked-files=all"
  ]);
  if (result.exitCode !== 0) {
    return null;
  }

  const changed = new Set<string>();
  for (const line of result.stdout.split(/\r?\n/)) {
    const entry = line.trimEnd().slice(3);
    if (!entry) {
      continue;
    }
    const [fromPath, toPath] = entry.split(" -> ");
    changed.add(normalizeRelPath(fromPath || entry));
    if (toPath) {
      changed.add(normalizeRelPath(toPath));
    }
  }

  return changed;
}

function sortedSetDiff(values: Set<string>, excluded: Set<string>): string[] {
  return Array.from(values)
    .filter((value) => !excluded.has(value))
    .sort((a, b) => a.localeCompare(b));
}

export interface GitScopeGuard {
  cwd: string;
  baselineChangedPaths: Set<string>;
}

export type GitChangeSnapshot = Set<string>;

export interface ScopeAllowlistOptions {
  cwd: string;
  targetFilePath: string;
  extensions: string[];
  allowAdditionalFiles: boolean;
  maxAdditionalFiles: number;
}

export async function createGitScopeGuard(
  cwd: string
): Promise<GitScopeGuard | null> {
  const gitRootResult = await runGitCommandSilent(cwd, ["rev-parse", "--show-toplevel"]);
  if (gitRootResult.exitCode !== 0) {
    return null;
  }
  const gitRoot = gitRootResult.stdout.trim();
  if (!gitRoot) {
    return null;
  }

  const baselineChangedPaths = await captureGitChangedPaths(gitRoot);
  if (baselineChangedPaths === null) {
    return null;
  }

  return { cwd: gitRoot, baselineChangedPaths };
}

export async function detectUnauthorizedGitChanges(
  guard: GitScopeGuard,
  allowedRelPaths: string[]
): Promise<string[] | null> {
  const currentChangedPaths = await captureGitChangedPaths(guard.cwd);
  if (currentChangedPaths === null) {
    return null;
  }

  const ignored = new Set(guard.baselineChangedPaths);
  for (const allowedPath of allowedRelPaths) {
    ignored.add(normalizeRelPath(allowedPath));
  }
  return sortedSetDiff(currentChangedPaths, ignored);
}

export async function captureGitChangeSnapshot(
  guard: GitScopeGuard
): Promise<GitChangeSnapshot | null> {
  const currentChangedPaths = await captureGitChangedPaths(guard.cwd);
  if (currentChangedPaths === null) {
    return null;
  }
  return currentChangedPaths;
}

export async function detectGitChangesSinceSnapshot(
  guard: GitScopeGuard,
  snapshot: GitChangeSnapshot
): Promise<string[] | null> {
  const currentChangedPaths = await captureGitChangedPaths(guard.cwd);
  if (currentChangedPaths === null) {
    return null;
  }
  return sortedSetDiff(currentChangedPaths, snapshot);
}

export async function buildScopeAllowlistForAttempt(
  guard: GitScopeGuard,
  options: ScopeAllowlistOptions
): Promise<string[] | null> {
  const targetRelPath = normalizeRelPath(
    path.relative(options.cwd, options.targetFilePath) ||
      path.basename(options.targetFilePath)
  );
  const allowed = new Set<string>([targetRelPath]);

  if (!options.allowAdditionalFiles || options.maxAdditionalFiles <= 0) {
    return Array.from(allowed);
  }

  const currentChangedPaths = await captureGitChangedPaths(guard.cwd);
  if (currentChangedPaths === null) {
    return null;
  }

  const allowedExtensions = new Set(options.extensions.map((ext) => ext.toLowerCase()));
  const targetDir = path.posix.dirname(targetRelPath);
  const additionalCandidates = Array.from(currentChangedPaths)
    .filter((changedPath) => !guard.baselineChangedPaths.has(changedPath))
    .filter((changedPath) => changedPath !== targetRelPath)
    .filter((changedPath) => path.posix.dirname(changedPath) === targetDir)
    .filter((changedPath) => !isLikelyTestRelPath(changedPath))
    .filter((changedPath) =>
      allowedExtensions.size === 0
        ? true
        : allowedExtensions.has(path.posix.extname(changedPath).toLowerCase())
    )
    .sort((a, b) => a.localeCompare(b))
    .slice(0, options.maxAdditionalFiles);

  for (const relPath of additionalCandidates) {
    allowed.add(relPath);
  }

  return Array.from(allowed);
}

export async function restoreUnauthorizedGitChanges(
  guard: GitScopeGuard,
  unauthorizedRelPaths: string[]
): Promise<void> {
  if (unauthorizedRelPaths.length === 0) {
    return;
  }

  await runGitCommandSilent(guard.cwd, [
    "restore",
    "--worktree",
    "--staged",
    "--",
    ...unauthorizedRelPaths
  ]);
  await runGitCommandSilent(guard.cwd, ["clean", "-f", "--", ...unauthorizedRelPaths]);
}

export async function restoreGitChangesSinceSnapshot(
  guard: GitScopeGuard,
  snapshot: GitChangeSnapshot
): Promise<string[] | null> {
  const changedSinceSnapshot = await detectGitChangesSinceSnapshot(guard, snapshot);
  if (changedSinceSnapshot === null) {
    return null;
  }
  if (changedSinceSnapshot.length === 0) {
    return changedSinceSnapshot;
  }
  await restoreUnauthorizedGitChanges(guard, changedSinceSnapshot);
  return changedSinceSnapshot;
}

export async function advanceGitScopeGuardBaseline(
  guard: GitScopeGuard
): Promise<boolean> {
  const currentChangedPaths = await captureGitChangedPaths(guard.cwd);
  if (currentChangedPaths === null) {
    return false;
  }
  guard.baselineChangedPaths = currentChangedPaths;
  return true;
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

export async function runShellCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  dryRun: boolean
): Promise<number> {
  if (dryRun) {
    process.stdout.write(`[dry-run] ${command}\n`);
    return 0;
  }

  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      stdio: "inherit"
    });

    child.on("error", () => resolve(1));
    child.on("close", (code) => resolve(code ?? 1));
  });
}

export interface CapturedCommandOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  combined: string;
}

export async function runShellCommandCapture(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  dryRun: boolean,
  captureLimitChars: number = 20_000
): Promise<CapturedCommandOutput> {
  if (dryRun) {
    process.stdout.write(`[dry-run] ${command}\n`);
    return { exitCode: 0, stdout: "", stderr: "", combined: "" };
  }

  const result = await runCommandCapture(command, {
    cwd,
    env,
    shell: true,
    inheritOutput: true,
    limit: Math.max(1, captureLimitChars)
  });
  return { ...result, combined: `${result.stdout}\n${result.stderr}`.trim() };
}

export interface RunAgentCommandOptions {
  commandTemplate: string;
  cwd: string;
  filePath: string;
  prompt: string;
  dryRun: boolean;
  extraVars?: Record<string, string>;
}

export async function runAgentCommand(
  options: RunAgentCommandOptions
): Promise<number> {
  const absolutePath = path.resolve(options.cwd, options.filePath);
  const fileVars = buildTemplateVars(absolutePath, options.cwd);
  const mergedVars: Record<string, string> = { prompt: options.prompt, ...fileVars };

  for (const [key, value] of Object.entries(options.extraVars ?? {})) {
    mergedVars[key.toLowerCase()] = value;
  }

  const command = renderCommandTemplate(options.commandTemplate, mergedVars);
  const env: NodeJS.ProcessEnv = {
    ...buildProcessEnv(process.env, fileVars),
    AI_PROMPT: options.prompt
  };

  for (const [key, value] of Object.entries(options.extraVars ?? {})) {
    env[`AI_${key.toUpperCase()}`] = value;
  }

  return runShellCommand(command, options.cwd, env, options.dryRun);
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
