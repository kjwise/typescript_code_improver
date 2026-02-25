const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { discoverFilesWithReport } = require("../dist/discover");

async function writeFile(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

test("discoverFilesWithReport excludes tests by default and reports skipped", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-discover-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    await writeFile(path.join(tempDir, "src/index.ts"), "export const x = 1;\n");
    await writeFile(path.join(tempDir, "src/index.test.ts"), "test('x', () => {});\n");
    await writeFile(path.join(tempDir, "src/tests/helper.ts"), "export const h = 1;\n");
    await writeFile(path.join(tempDir, "src/not-code.md"), "# note\n");

    const report = await discoverFilesWithReport({
      cwd: tempDir,
      targets: ["src"],
      extensions: [".ts"],
      ignoreNames: ["node_modules", "dist", ".git"],
      excludeTests: true
    });

    const runnableRel = report.runnableFiles.map((file) => path.relative(tempDir, file));
    const skippedRel = report.skippedTestFiles.map((file) =>
      path.relative(tempDir, file)
    );

    assert.deepEqual(runnableRel, ["src/index.ts"]);
    assert.deepEqual(skippedRel.sort(), ["src/index.test.ts", "src/tests/helper.ts"]);
  } finally {
    await cleanup();
  }
});

test("discoverFilesWithReport includes tests when requested", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-discover-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    await writeFile(path.join(tempDir, "src/main.ts"), "export const main = true;\n");
    await writeFile(path.join(tempDir, "src/main.spec.ts"), "describe('x', () => {});\n");

    const report = await discoverFilesWithReport({
      cwd: tempDir,
      targets: ["src"],
      extensions: [".ts"],
      ignoreNames: ["node_modules", "dist", ".git"],
      excludeTests: false
    });

    const runnableRel = report.runnableFiles.map((file) => path.relative(tempDir, file));
    assert.deepEqual(runnableRel.sort(), ["src/main.spec.ts", "src/main.ts"]);
    assert.equal(report.skippedTestFiles.length, 0);
  } finally {
    await cleanup();
  }
});
