/*
 * Intent: Orchestrate the gated intent-header workflow for production source files.
 * Purpose: Load IntentHeadersGatedOptions, discover runnable files, optionally run baseline tests, and delegate per-file attempts to processIntentHeadersFiles.
 * Mappings: process.env -> loadIntentHeadersGatedOptions -> options; discoverFilesWithReport(...) -> runnableFiles/skippedTestFiles; { files, options, baseline, scopeGuard } -> failedFiles via processIntentHeadersFiles.
 * Side effects: Reads environment/git state, writes status to stdout/stderr, sets process.exitCode, and may call process.exit(1).
 */
import path from "node:path";
import { discoverFilesWithReport } from "../discover";
import {
  processIntentHeadersFiles,
  runIntentHeadersTests
} from "./intentHeadersGatedExecution";
import {
  createGitScopeGuard,
  GitScopeGuard
} from "./shared";
import { createTestBaseline } from "./intentHeadersGatedFileState";
import { loadIntentHeadersGatedOptions } from "./intentHeadersGatedOptions";

async function main(): Promise<void> {
  const options = await loadIntentHeadersGatedOptions(process.env);

  if (!options.dryRun && !options.agentCommand) {
    throw new Error("AI_AGENT_CMD is required. Example: AI_AGENT_CMD='codex exec {prompt}'");
  }

  const discovery = await discoverFilesWithReport({
    cwd: options.cwd,
    targets: options.targets,
    extensions: options.extensions,
    ignoreNames: options.ignoreNames,
    excludeTests: true
  });

  if (discovery.runnableFiles.length === 0) {
    process.stderr.write("[warn] No production files found.\n");
    process.exitCode = 1;
    return;
  }

  const baseline = await createTestBaseline(discovery.skippedTestFiles);
  let scopeGuard: GitScopeGuard | null = options.enforceScope
    ? await createGitScopeGuard(options.cwd)
    : null;

  if (options.enforceScope && scopeGuard === null) {
    process.stderr.write("[warn] scope requested but git baseline unavailable\n");
  }
  if (scopeGuard !== null) {
    process.stdout.write("[info] git scope guard enabled\n");
  }

  if (!options.dryRun && options.baselineTests) {
    const baselineTests = await runIntentHeadersTests(options);
    if (baselineTests.exitCode !== 0) {
      process.stderr.write(`[fatal] baseline tests failed (exit ${baselineTests.exitCode})\n`);
      process.exit(1);
    }
  }

  process.stdout.write(`[info] processing ${discovery.runnableFiles.length} files\n`);

  const files = discovery.runnableFiles.slice().sort((a, b) => a.localeCompare(b));
  const { failedFiles } = await processIntentHeadersFiles({
    files,
    options,
    baseline,
    scopeGuard
  });

  if (failedFiles.length > 0) {
    process.stderr.write(`[done] failed files: ${failedFiles.length}\n`);
    for (const failedFile of failedFiles) {
      process.stderr.write(`  - ${path.relative(options.cwd, failedFile)}\n`);
    }
    process.exitCode = 1;
    return;
  }

  process.stdout.write("[done] intent headers applied successfully\n");
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[fatal] ${message}\n`);
  process.exit(1);
});
