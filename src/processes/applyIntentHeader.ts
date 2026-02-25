/**
 * Intent: Execute the per-file intent-header agent pass for the target selected by `AI_FILE_PATH`.
 * Purpose: As this script entrypoint, it resolves repo cwd, prepares template vars, renders the intent prompt, and runs one agent command invocation.
 * Mappings: env (`AI_FILE_PATH`, `INTENT_PROMPT_FILE`, `PROCESS_DRY_RUN`, `AI_AGENT_CMD`) -> `renderPromptTemplate(...)` output -> `runAgentCommand(...)` exit code; deps: `resolveRepoCwd`, `buildTemplateVars`, `runAgentCommand`.
 * Side effects: may call `process.chdir`, reads prompt template content from disk, executes an external command, writes `[intent]`/`[fatal]` to stdio, and may terminate with `process.exit(...)`.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { buildTemplateVars } from "../template";
import {
  getToolRoot,
  loadPromptTemplateFromFile,
  parseBoolean,
  renderPromptTemplate,
  resolveRepoCwd,
  runAgentCommand
} from "./shared";

const DEFAULT_PROMPT_FILE = "prompts/intent-header.md";

async function main(): Promise<void> {
  const initialCwd = process.cwd();
  const repoCwd = await resolveRepoCwd(process.env, initialCwd);
  if (repoCwd !== initialCwd) {
    process.chdir(repoCwd);
  }

  const rawFilePath = process.env.AI_FILE_PATH;
  if (!rawFilePath) {
    throw new Error("AI_FILE_PATH is required (this script is run per file).");
  }

  const cwd = process.cwd();
  const filePath = path.resolve(rawFilePath);
  const vars = buildTemplateVars(filePath, cwd);

  const toolRoot = getToolRoot();
  const promptFileRaw = process.env.INTENT_PROMPT_FILE?.trim();
  const promptFile = promptFileRaw
    ? path.resolve(cwd, promptFileRaw)
    : path.resolve(toolRoot, DEFAULT_PROMPT_FILE);

  const promptTemplate = await loadPromptTemplateFromFile(promptFile, cwd, process.env);
  const dryRun = parseBoolean(process.env.PROCESS_DRY_RUN, false);
  const agentCommand = process.env.AI_AGENT_CMD ?? "";
  if (!agentCommand && !dryRun) {
    throw new Error(
      "AI_AGENT_CMD is required. Example: AI_AGENT_CMD='codex exec {prompt}'"
    );
  }

  const prompt = renderPromptTemplate(promptTemplate, {
    FILE_PATH: vars.path,
    FILE_RELPATH: vars.relpath,
    FILE_DIR: vars.dir,
    FILE_NAME: vars.name,
    FILE_STEM: vars.stem,
    FILE_EXT: vars.ext,
    TEST_CMD: process.env.TEST_CMD ?? "",
    TEST_EXIT_CODE: "",
    TEST_OUTPUT: "",
    ATTEMPT: "1",
    MAX_ATTEMPTS: "1"
  });

  process.stdout.write(`[intent] ${vars.relpath}\n`);

  const exitCode = await runAgentCommand({
    commandTemplate: agentCommand || "echo {prompt}",
    cwd,
    filePath: vars.path,
    prompt,
    dryRun
  });

  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[fatal] ${message}\n`);
  process.exit(1);
});
