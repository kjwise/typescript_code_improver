/**
 * Intent: Centralize shared subprocess execution utilities used by process workflows.
 * Purpose: Expose command runners for inherited/captured shell execution and agent-command templating.
 * Mappings: `runCommandCapture(command, options)` -> `{ exitCode, stdout, stderr }`; `runShellCommandCapture(...)` -> `{ exitCode, stdout, stderr, combined }`.
 * Mappings: `RunAgentCommandOptions` (`commandTemplate`, `cwd`, `filePath`, `prompt`, `extraVars`) -> rendered command/env via `buildTemplateVars`, `renderCommandTemplate`, and `buildProcessEnv`, then exit code.
 * Side effects: Spawns child processes via `spawn`, writes passthrough/dry-run output to `process.stdout`/`process.stderr`, and reads `process.env`.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import {
  buildProcessEnv,
  buildTemplateVars,
  renderCommandTemplate
} from "../template";

export interface CommandCaptureResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandCaptureOptions {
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

export async function runCommandCapture(
  command: string,
  options: CommandCaptureOptions
): Promise<CommandCaptureResult> {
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
