/**
 * Intent: Run a command template for each target file with bounded parallel workers.
 * Purpose: Export `runPerFile` to render per-file commands, execute them, and aggregate pass/fail results.
 * Mappings: `files[]` + `RunOptions` -> `RunSummary`; `commandTemplate` + `buildTemplateVars`/`renderCommandTemplate` -> executable shell command; key dependencies are `spawn`, `renderCommandTemplate`, and `buildTemplateVars`.
 * Side effects: Starts child shell processes, streams progress/errors to stdout/stderr, and derives child env via `buildProcessEnv(process.env, vars)`.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import {
  buildProcessEnv,
  buildTemplateVars,
  renderCommandTemplate
} from "./template";

export interface RunOptions {
  cwd: string;
  commandTemplate: string;
  dryRun: boolean;
  concurrency: number;
  failFast: boolean;
}

export interface RunSummary {
  total: number;
  succeeded: number;
  failed: number;
  failedFiles: string[];
}

interface FileResult {
  ok: boolean;
  filePath: string;
}

function runShellCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<number> {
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

export async function runPerFile(
  files: string[],
  options: RunOptions
): Promise<RunSummary> {
  const total = files.length;
  const limit = Math.max(1, Math.min(options.concurrency, Math.max(total, 1)));
  const results: FileResult[] = [];
  let nextIndex = 0;
  let stopScheduling = false;

  async function worker(): Promise<void> {
    while (true) {
      if (stopScheduling) {
        return;
      }

      const current = nextIndex;
      nextIndex += 1;
      if (current >= total) {
        return;
      }

      const filePath = files[current];
      const vars = buildTemplateVars(filePath, options.cwd);
      const command = renderCommandTemplate(options.commandTemplate, vars);
      const relpath = path.relative(options.cwd, filePath) || path.basename(filePath);

      process.stdout.write(`[${current + 1}/${total}] ${relpath}\n`);

      if (options.dryRun) {
        process.stdout.write(`  [dry-run] ${command}\n`);
        results.push({ ok: true, filePath });
        continue;
      }

      const exitCode = await runShellCommand(
        command,
        options.cwd,
        buildProcessEnv(process.env, vars)
      );

      const ok = exitCode === 0;
      results.push({ ok, filePath });

      if (!ok) {
        process.stderr.write(`  [error] exit code ${exitCode}\n`);
        if (options.failFast) {
          stopScheduling = true;
          return;
        }
      }
    }
  }

  const workers = Array.from({ length: limit }, () => worker());
  await Promise.all(workers);

  const failedFiles = results.filter((entry) => !entry.ok).map((entry) => entry.filePath);
  const failed = failedFiles.length;
  const succeeded = results.length - failed;

  return {
    total: results.length,
    succeeded,
    failed,
    failedFiles
  };
}
