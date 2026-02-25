/**
 * Intent: Provide the CLI entrypoint for running the per-file TypeScript improvement loop.
 * Purpose: Resolve repo cwd, parse CLI/env options, discover runnable files, and run the per-file executor.
 * Mappings: `process.argv` + `process.env` -> `parseCli` -> `discoverFilesWithReport` (`runnableFiles`, `skippedTestFiles`) -> `runPerFile` summary.
 * Side effects: Reads env, may call `process.chdir`, writes status/failure logs to stdout/stderr, and sets exit state.
 */
import path from "node:path";
import { parseCli, printHelp } from "./cli";
import { discoverFilesWithReport } from "./discover";
import { resolveRepoCwd } from "./processes/shared";
import { runPerFile } from "./runner";

async function main(): Promise<void> {
  const initialCwd = process.cwd();
  const repoCwd = await resolveRepoCwd(process.env, initialCwd);
  if (repoCwd !== initialCwd) {
    process.chdir(repoCwd);
  }

  const options = parseCli(process.argv.slice(2), process.env);

  if (options.help) {
    printHelp();
    return;
  }

  const cwd = process.cwd();
  const discovery = await discoverFilesWithReport({
    cwd,
    targets: options.targets,
    extensions: options.extensions,
    ignoreNames: options.ignoreNames,
    // listTests must always reflect the default production mode skip set
    excludeTests: options.listTests ? true : options.excludeTests
  });

  if (options.listTests) {
    if (discovery.skippedTestFiles.length === 0) {
      process.stdout.write("[info] no test files would be skipped\n");
      return;
    }

    process.stdout.write(
      `[info] ${discovery.skippedTestFiles.length} test file(s) would be skipped by default\n`
    );
    for (const skippedFile of discovery.skippedTestFiles) {
      process.stdout.write(`${path.relative(cwd, skippedFile)}\n`);
    }
    return;
  }

  const files = discovery.runnableFiles;
  if (files.length === 0) {
    process.stderr.write("[warn] No files matched the provided filters.\n");
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `[info] matched ${files.length} file(s) from ${options.targets.length} target(s)\n`
  );
  if (options.excludeTests) {
    process.stdout.write("[info] excluding test files/directories\n");
  }

  const summary = await runPerFile(files, {
    cwd,
    commandTemplate: options.commandTemplate,
    dryRun: options.dryRun,
    concurrency: options.concurrency,
    failFast: options.failFast
  });

  process.stdout.write(
    `[done] success=${summary.succeeded} failed=${summary.failed} total=${summary.total}\n`
  );

  if (summary.failed > 0) {
    process.stderr.write("[failures]\n");
    for (const failedFile of summary.failedFiles) {
      process.stderr.write(`  - ${path.relative(cwd, failedFile)}\n`);
    }
    process.exitCode = 1;
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[fatal] ${message}\n`);
  process.exit(1);
});
