const assert = require("node:assert/strict");
const test = require("node:test");
const { parseCli } = require("../dist/cli");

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
