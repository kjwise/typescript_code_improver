const assert = require("node:assert/strict");
const test = require("node:test");
const { parseCli, printHelp } = require("../dist/cli");

test("parseCli throws when command is missing for normal runs", () => {
  assert.throws(
    () =>
      parseCli([], {
        TARGETS: "src",
        EXT: ".ts"
      }),
    /Missing command template/
  );
});

test("parseCli allows list-tests mode without AI command", () => {
  const options = parseCli([], {
    TARGETS: "src",
    LIST_TESTS: "1"
  });
  assert.equal(options.listTests, true);
  assert.equal(options.commandTemplate, "");
});

test("parseCli merges env and argv values with normalized extensions", () => {
  const options = parseCli(
    ["--targets", "lib", "--ext", "TS,.tsx", "--include-tests", "--command", "echo {path}"],
    {
      TARGETS: "src",
      EXT: ".js",
      EXCLUDE_TESTS: "1"
    }
  );

  assert.deepEqual(options.targets, ["src", "lib"]);
  assert.deepEqual(options.extensions, [".js", ".ts", ".tsx"]);
  assert.equal(options.excludeTests, false);
  assert.equal(options.commandTemplate, "echo {path}");
});

test("parseCli applies defaults and truthy/falsey env flags", () => {
  const options = parseCli([], {
    AI_CMD: "echo {path}",
    EXCLUDE_TESTS: "off",
    DRY_RUN: "yes",
    FAIL_FAST: "ON",
    CONCURRENCY: "NaN"
  });

  assert.deepEqual(options.targets, ["."]);
  assert.deepEqual(options.extensions, [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
  assert.equal(options.excludeTests, false);
  assert.equal(options.dryRun, true);
  assert.equal(options.failFast, true);
  assert.equal(options.concurrency, 1);
});

test("parseCli supports help mode without command template", () => {
  const options = parseCli(["--help"], {});
  assert.equal(options.help, true);
  assert.equal(options.commandTemplate, "");
});

test("parseCli throws on unknown arguments", () => {
  assert.throws(() => parseCli(["--unknown"], { AI_CMD: "echo {path}" }), /Unknown argument/);
});

test("parseCli throws when required flag values are missing", () => {
  assert.throws(
    () => parseCli(["--targets"], { AI_CMD: "echo {path}" }),
    /Missing value for --targets/
  );
  assert.throws(
    () => parseCli(["--command"], { AI_CMD: "echo {path}" }),
    /Missing value for --command/
  );
});

test("parseCli keeps previous concurrency when --concurrency is invalid", () => {
  const options = parseCli(["--concurrency", "0"], {
    AI_CMD: "echo {path}",
    CONCURRENCY: "3"
  });
  assert.equal(options.concurrency, 3);
});

test("printHelp emits usage and placeholders", () => {
  const originalWrite = process.stdout.write;
  let output = "";
  process.stdout.write = ((chunk) => {
    output += String(chunk);
    return true;
  });

  try {
    printHelp();
  } finally {
    process.stdout.write = originalWrite;
  }

  assert.match(output, /Usage: node dist\/index\.js \[options\]/);
  assert.match(output, /Template placeholders:/);
});
