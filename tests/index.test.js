const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const TOOL_ROOT = path.resolve(__dirname, "..");
const NODE_BIN = process.execPath;
const INDEX_SCRIPT = path.join(TOOL_ROOT, "dist/index.js");

function runIndex(args = [], env = {}) {
  return spawnSync(NODE_BIN, [INDEX_SCRIPT, ...args], {
    cwd: TOOL_ROOT,
    env: {
      ...process.env,
      ...env
    },
    encoding: "utf8"
  });
}

async function writeFile(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

test("index prints help and exits successfully", () => {
  const result = runIndex(["--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: node dist\/index\.js \[options\]/);
});

test("index list-tests prints no skipped tests when none exist", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-index-list-none-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    await writeFile(path.join(tempDir, "src/main.ts"), "export const main = 1;\n");

    const result = runIndex([], {
      REPO_ROOT: tempDir,
      TARGETS: "src",
      LIST_TESTS: "1"
    });

    assert.equal(result.status, 0);
    assert.match(result.stdout, /no test files would be skipped/i);
  } finally {
    await cleanup();
  }
});

test("index list-tests reports skipped test files", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-index-list-skipped-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    await writeFile(path.join(tempDir, "src/main.ts"), "export const main = 1;\n");
    await writeFile(path.join(tempDir, "src/main.test.ts"), "export const testValue = 2;\n");

    const result = runIndex([], {
      REPO_ROOT: tempDir,
      TARGETS: "src",
      LIST_TESTS: "1"
    });

    assert.equal(result.status, 0);
    assert.match(result.stdout, /test file\(s\) would be skipped/i);
    assert.match(result.stdout, /src[\/\\]main\.test\.ts/);
  } finally {
    await cleanup();
  }
});

test("index exits with warning when no runnable files match", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-index-empty-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    await writeFile(path.join(tempDir, "src/only.test.ts"), "export const x = 1;\n");

    const result = runIndex([], {
      REPO_ROOT: tempDir,
      TARGETS: "src",
      AI_CMD: "echo {path}"
    });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /No files matched the provided filters/i);
  } finally {
    await cleanup();
  }
});

test("index dry-run reports successful summary for runnable files", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-index-dry-run-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    await writeFile(path.join(tempDir, "src/main.ts"), "export const main = 1;\n");

    const result = runIndex([], {
      REPO_ROOT: tempDir,
      TARGETS: "src",
      AI_CMD: "echo {path}",
      DRY_RUN: "1"
    });

    assert.equal(result.status, 0);
    assert.match(result.stdout, /\[dry-run\]/i);
    assert.match(result.stdout, /\[done\] success=1 failed=0 total=1/);
  } finally {
    await cleanup();
  }
});

test("index reports failures when command exits non-zero", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-index-failure-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    await writeFile(path.join(tempDir, "src/main.ts"), "export const main = 1;\n");

    const result = runIndex([], {
      REPO_ROOT: tempDir,
      TARGETS: "src",
      AI_CMD: `${NODE_BIN} -e \"process.exit(1)\"`
    });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /\[failures\]/);
    assert.match(result.stderr, /src[\/\\]main\.ts/);
  } finally {
    await cleanup();
  }
});
