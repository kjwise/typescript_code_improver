/**
 * Intent: Centralize shared process helpers used by ts_code_improver workflows.
 * Purpose: Parse env/traversal options, resolve repo paths/templates, guard git scope, and run shell/agent commands.
 * Mappings: process/env + file/template inputs -> TraversalOptions, rendered prompt/commands, git change sets, and exit/output data; depends on node:child_process, node:fs, and ../template.
 * Side effects: Reads files and git state, spawns git/shell subprocesses, and writes subprocess or dry-run output to stdout/stderr.
 */
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { buildTemplateVars, renderCommandTemplate } from "../template";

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
  if (!value) {
    return [];
  }

  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function normalizeExtensions(values: string[]): string[] {
  return values.map((value) =>
    value.startsWith(".") ? value.toLowerCase() : `.${value.toLowerCase()}`
  );
}

export function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback;
  }

  const normalized = value.toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }

  return fallback;
}

export function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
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
  // Runtime path is <toolRoot>/dist/processes when compiled.
  return path.resolve(__dirname, "../..");
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function findGitRoot(startDir: string): Promise<string | null> {
  let current = path.resolve(startDir);

  while (true) {
    if (await pathExists(path.join(current, ".git"))) {
      return current;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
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

const TEST_DIRECTORY_NAMES = new Set([
  "__snapshots__",
  "__tests__",
  "cypress",
  "e2e",
  "spec",
  "specs",
  "test",
  "tests"
]);

const TEST_FILE_PATTERNS: RegExp[] = [
  /\.(test|spec|e2e|cy)\.[^.]+$/i,
  /(^|[._-])(test|spec|e2e|cy)\.[^.]+$/i
];

export function isLikelyTestRelPath(relPath: string): boolean {
  const normalized = normalizeRelPath(relPath);
  const parts = normalized.split("/");
  const fileName = parts[parts.length - 1] ?? "";

  for (const segment of parts.slice(0, -1)) {
    if (TEST_DIRECTORY_NAMES.has(segment.toLowerCase())) {
      return true;
    }
  }

  for (const pattern of TEST_FILE_PATTERNS) {
    if (pattern.test(fileName)) {
      return true;
    }
  }

  return false;
}

interface SilentCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function runCommandCaptureSilent(
  command: string,
  args: string[],
  cwd: string
): Promise<SilentCommandResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", () => {
      resolve({ exitCode: 1, stdout, stderr });
    });
    child.on("close", (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

async function runGitCommandSilent(
  cwd: string,
  args: string[]
): Promise<SilentCommandResult> {
  return runCommandCaptureSilent("git", args, cwd);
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
  const lines = result.stdout.split(/\r?\n/).map((line) => line.trimEnd());
  for (const line of lines) {
    if (!line) {
      continue;
    }

    const entry = line.slice(3);
    if (entry.includes(" -> ")) {
      const [fromPath, toPath] = entry.split(" -> ");
      if (fromPath) {
        changed.add(normalizeRelPath(fromPath));
      }
      if (toPath) {
        changed.add(normalizeRelPath(toPath));
      }
      continue;
    }

    changed.add(normalizeRelPath(entry));
  }

  return changed;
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

  const allowed = new Set(allowedRelPaths.map(normalizeRelPath));
  const unauthorized: string[] = [];

  for (const changedPath of currentChangedPaths) {
    if (guard.baselineChangedPaths.has(changedPath)) {
      continue;
    }
    if (allowed.has(changedPath)) {
      continue;
    }
    unauthorized.push(changedPath);
  }

  unauthorized.sort((a, b) => a.localeCompare(b));
  return unauthorized;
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

  const changedSinceSnapshot: string[] = [];
  for (const changedPath of currentChangedPaths) {
    if (snapshot.has(changedPath)) {
      continue;
    }
    changedSinceSnapshot.push(changedPath);
  }

  changedSinceSnapshot.sort((a, b) => a.localeCompare(b));
  return changedSinceSnapshot;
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
  const additionalCandidates: string[] = [];

  for (const changedPath of currentChangedPaths) {
    if (guard.baselineChangedPaths.has(changedPath)) {
      continue;
    }
    if (changedPath === targetRelPath) {
      continue;
    }
    if (path.posix.dirname(changedPath) !== targetDir) {
      continue;
    }
    if (isLikelyTestRelPath(changedPath)) {
      continue;
    }
    if (allowedExtensions.size > 0) {
      const changedExt = path.posix.extname(changedPath).toLowerCase();
      if (!allowedExtensions.has(changedExt)) {
        continue;
      }
    }
    additionalCandidates.push(changedPath);
  }

  additionalCandidates.sort((a, b) => a.localeCompare(b));
  for (const relPath of additionalCandidates.slice(0, options.maxAdditionalFiles)) {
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

  const baseMatch = lines[firstNonEmptyIndex].match(
    /^<!--\s*base:\s*(.+?)\s*-->$/i
  );
  if (!baseMatch) {
    return raw;
  }

  const baseFromPrompt = baseMatch[1];
  const baseFromEnv = env.PROMPT_BASE_FILE;
  const basePath = baseFromEnv && baseFromEnv.trim() ? baseFromEnv : baseFromPrompt;

  lines.splice(firstNonEmptyIndex, 1);
  if (lines[firstNonEmptyIndex]?.trim() === "") {
    lines.splice(firstNonEmptyIndex, 1);
  }

  const body = lines.join("\n");
  const resolvedBasePath = (() => {
    if (path.isAbsolute(basePath)) {
      return basePath;
    }

    if (baseFromEnv && baseFromEnv.trim()) {
      return path.resolve(cwd, basePath);
    }

    return path.resolve(path.dirname(promptFilePath), basePath);
  })();
  const base = await fs.readFile(resolvedBasePath, "utf8");

  const marker = "{{TASK_BODY}}";
  if (base.includes(marker)) {
    return base.replace(marker, body.trimStart());
  }

  return `${base.trimEnd()}\n\n${body.trimStart()}`;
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

  const limit = Math.max(1, captureLimitChars);
  const trimToLimit = (value: string): string => {
    return value.length > limit ? value.slice(value.length - limit) : value;
  };

  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      stdio: ["inherit", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      process.stdout.write(text);
      stdout = trimToLimit(stdout + text);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      process.stderr.write(text);
      stderr = trimToLimit(stderr + text);
    });

    child.on("error", () => {
      resolve({ exitCode: 1, stdout, stderr, combined: `${stdout}\n${stderr}`.trim() });
    });

    child.on("close", (code) => {
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
        combined: `${stdout}\n${stderr}`.trim()
      });
    });
  });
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
  const mergedVars: Record<string, string> = {
    prompt: options.prompt,
    path: fileVars.path,
    relpath: fileVars.relpath,
    dir: fileVars.dir,
    name: fileVars.name,
    stem: fileVars.stem,
    ext: fileVars.ext
  };

  for (const [key, value] of Object.entries(options.extraVars ?? {})) {
    mergedVars[key.toLowerCase()] = value;
  }

  const command = renderCommandTemplate(options.commandTemplate, mergedVars);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AI_PROMPT: options.prompt,
    AI_FILE_PATH: fileVars.path,
    AI_FILE_RELPATH: fileVars.relpath,
    AI_FILE_DIR: fileVars.dir,
    AI_FILE_NAME: fileVars.name,
    AI_FILE_STEM: fileVars.stem,
    AI_FILE_EXT: fileVars.ext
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
