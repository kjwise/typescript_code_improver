/**
 * Intent: Define the CLI contract used by the tool's startup/entrypoint flow.
 * Purpose: Parse flags and environment into validated `CliOptions`, and print usage text.
 * Mappings: `argv` + `env` -> `CliOptions` (`parseCli` via `splitList`, `parseBoolean`, `parsePositiveInt`); `printHelp()` -> newline-joined usage lines on stdout.
 * Side effects: Reads `TARGETS`/`EXT`/`AI_CMD` and related keys from `NodeJS.ProcessEnv`, writes with `process.stdout.write`, and throws on invalid args.
 */
export interface CliOptions {
  targets: string[];
  extensions: string[];
  ignoreNames: string[];
  excludeTests: boolean;
  listTests: boolean;
  commandTemplate: string;
  concurrency: number;
  dryRun: boolean;
  failFast: boolean;
  help: boolean;
}

function splitList(value: string | undefined): string[] {
  if (!value) {
    return [];
  }
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeExt(ext: string): string {
  return ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function isTruthy(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function parseBoolean(
  value: string | undefined,
  fallback: boolean
): boolean {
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

function readFlagValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (!value || value.startsWith("-")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

export function parseCli(argv: string[], env: NodeJS.ProcessEnv): CliOptions {
  const options: CliOptions = {
    targets: splitList(env.TARGETS),
    extensions: splitList(env.EXT).map(normalizeExt),
    ignoreNames: splitList(env.IGNORE),
    excludeTests: parseBoolean(env.EXCLUDE_TESTS, true),
    listTests: parseBoolean(env.LIST_TESTS, false),
    commandTemplate: env.AI_CMD ?? "",
    concurrency: parsePositiveInt(env.CONCURRENCY, 1),
    dryRun: isTruthy(env.DRY_RUN),
    failFast: isTruthy(env.FAIL_FAST),
    help: false
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    switch (token) {
      case "-h":
      case "--help":
        options.help = true;
        break;
      case "--targets":
        options.targets.push(...splitList(readFlagValue(argv, index, token)));
        index += 1;
        break;
      case "--ext":
        options.extensions.push(
          ...splitList(readFlagValue(argv, index, token)).map(normalizeExt)
        );
        index += 1;
        break;
      case "--ignore":
        options.ignoreNames.push(...splitList(readFlagValue(argv, index, token)));
        index += 1;
        break;
      case "--exclude-tests":
        options.excludeTests = true;
        break;
      case "--include-tests":
        options.excludeTests = false;
        break;
      case "--list-tests":
        options.listTests = true;
        break;
      case "--command":
        options.commandTemplate = readFlagValue(argv, index, token);
        index += 1;
        break;
      case "--concurrency":
        options.concurrency = parsePositiveInt(
          readFlagValue(argv, index, token),
          options.concurrency
        );
        index += 1;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--fail-fast":
        options.failFast = true;
        break;
      default:
        throw new Error(`Unknown argument: ${token}`);
    }
  }

  if (options.targets.length === 0) {
    options.targets = ["."];
  }

  if (options.extensions.length === 0) {
    options.extensions = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
  }

  if (!options.help && !options.listTests && !options.commandTemplate) {
    throw new Error("Missing command template. Set AI_CMD or pass --command.");
  }

  return options;
}

export function printHelp(): void {
  const lines = [
    "Usage: node dist/index.js [options]",
    "",
    "Options:",
    "  --targets <csv>      Files/directories to process (default: .)",
    "  --ext <csv>          Allowed extensions (default: .ts,.tsx,.js,.jsx,.mjs,.cjs)",
    "  --ignore <csv>       File/dir names to skip while traversing",
    "  --exclude-tests      Skip test files/directories (default)",
    "  --include-tests      Allow test files/directories",
    "  --list-tests         List files skipped by default test exclusion",
    "  --command <string>   Shell command template for each file",
    "  --concurrency <n>    Number of parallel workers (default: 1)",
    "  --dry-run            Print commands without executing",
    "  --fail-fast          Stop scheduling new files on first failure",
    "  --help               Show this help message",
    "",
    "Template placeholders:",
    "  {path} {relpath} {dir} {name} {stem} {ext}"
  ];

  process.stdout.write(`${lines.join("\n")}\n`);
}
