const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const TOOL_ROOT = path.resolve(__dirname, "..");
const NODE_BIN = process.execPath;
const INTENT_SCRIPT = path.join(TOOL_ROOT, "dist/processes/intentHeadersGated.js");
const REFACTOR_SCRIPT = path.join(
  TOOL_ROOT,
  "dist/processes/refactorWordLimit.js"
);
const COVERAGE_SCRIPT = path.join(
  TOOL_ROOT,
  "dist/processes/increaseCoverage.js"
);
const APPLY_INTENT_HEADER_SCRIPT = path.join(
  TOOL_ROOT,
  "dist/processes/applyIntentHeader.js"
);

function runNodeScript(scriptPath, env, cwd) {
  return spawnSync(NODE_BIN, [scriptPath], {
    cwd,
    env: {
      ...process.env,
      ...env
    },
    encoding: "utf8"
  });
}

function runCommand(command, args, cwd) {
  return spawnSync(command, args, {
    cwd,
    encoding: "utf8"
  });
}

async function writeFile(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

test("intent flow restores file when AI command fails after writing", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-intent-rollback-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    const filePath = path.join(tempDir, "src/main.ts");
    const original = "export function value(): number {\n  return 1;\n}\n";
    await writeFile(filePath, original);

    const result = runNodeScript(
      INTENT_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        TEST_CMD: `${NODE_BIN} -e "process.exit(0)"`,
        TEST_OUTPUT_LIMIT_CHARS: "20000",
        INTENT_MAX_ATTEMPTS: "1",
        INTENT_BASELINE_TESTS: "0",
        PROCESS_DRY_RUN: "0",
        ENFORCE_SCOPE: "0",
        PROMPT_BASE_FILE: path.join(TOOL_ROOT, "prompts/_base.md"),
        INTENT_PROMPT_FILE: path.join(TOOL_ROOT, "prompts/intent-header.md"),
        AI_AGENT_CMD: `${NODE_BIN} -e "const fs=require('fs');fs.writeFileSync(process.env.AI_FILE_PATH,'BROKEN\\n');process.exit(1)"`
      },
      TOOL_ROOT
    );

    assert.notEqual(result.status, 0);
    const after = await fs.readFile(filePath, "utf8");
    assert.equal(after, original);
  } finally {
    await cleanup();
  }
});

test("refactor flow restores file when post-edit tests fail", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-refactor-rollback-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    const filePath = path.join(tempDir, "src/main.ts");
    const original =
      'export function text(): string {\n  return "one two three four five six";\n}\n';
    await writeFile(filePath, original);

    const result = runNodeScript(
      REFACTOR_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        WORD_LIMIT: "1",
        REF_MAX_ATTEMPTS: "1",
        TEST_CMD: `${NODE_BIN} -e "process.exit(1)"`,
        TEST_OUTPUT_LIMIT_CHARS: "20000",
        PROCESS_DRY_RUN: "0",
        ENFORCE_SCOPE: "0",
        PROMPT_BASE_FILE: path.join(TOOL_ROOT, "prompts/_base.md"),
        REFACTOR_PROMPT_FILE: path.join(
          TOOL_ROOT,
          "prompts/refactor-word-limit.md"
        ),
        AI_AGENT_CMD: `${NODE_BIN} -e "const fs=require('fs');fs.writeFileSync(process.env.AI_FILE_PATH,'export const changed = 1;\\n');process.exit(0)"`
      },
      TOOL_ROOT
    );

    assert.notEqual(result.status, 0);
    const after = await fs.readFile(filePath, "utf8");
    assert.equal(after, original);
  } finally {
    await cleanup();
  }
});

test("intent flow scope guard reverts off-target edits in git repos", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-scope-guard-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    const mainFile = path.join(tempDir, "src/main.ts");
    const otherFile = path.join(tempDir, "src/other.ts");
    const mainOriginal = "export const main = 1;\n";
    const otherOriginal = "export const other = 2;\n";
    await writeFile(mainFile, mainOriginal);
    await writeFile(otherFile, otherOriginal);

    assert.equal(runCommand("git", ["init"], tempDir).status, 0);
    assert.equal(
      runCommand("git", ["config", "user.email", "tester@example.com"], tempDir).status,
      0
    );
    assert.equal(runCommand("git", ["config", "user.name", "tester"], tempDir).status, 0);
    assert.equal(runCommand("git", ["add", "."], tempDir).status, 0);
    assert.equal(runCommand("git", ["commit", "-m", "init"], tempDir).status, 0);

    const result = runNodeScript(
      INTENT_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        TEST_CMD: `${NODE_BIN} -e "process.exit(0)"`,
        TEST_OUTPUT_LIMIT_CHARS: "20000",
        INTENT_MAX_ATTEMPTS: "1",
        INTENT_BASELINE_TESTS: "0",
        PROCESS_DRY_RUN: "0",
        ENFORCE_SCOPE: "1",
        PROMPT_BASE_FILE: path.join(TOOL_ROOT, "prompts/_base.md"),
        INTENT_PROMPT_FILE: path.join(TOOL_ROOT, "prompts/intent-header.md"),
        AI_AGENT_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');fs.writeFileSync(process.env.AI_FILE_PATH,'// Intent: x\\n// Purpose: y\\n// Mappings: z\\nexport const main = 3;\\n');fs.writeFileSync(p.join(process.cwd(),'src','other.ts'),'export const other = 99;\\n');process.exit(0)"`
      },
      TOOL_ROOT
    );

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /scope violation/i);

    const mainAfter = await fs.readFile(mainFile, "utf8");
    const otherAfter = await fs.readFile(otherFile, "utf8");
    assert.equal(mainAfter, mainOriginal);
    assert.equal(otherAfter, otherOriginal);
  } finally {
    await cleanup();
  }
});

test("intent flow scope guard allows sequential in-scope edits across files", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-scope-advance-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    const alphaFile = path.join(tempDir, "src/alpha.ts");
    const betaFile = path.join(tempDir, "src/beta.ts");
    const alphaOriginal = "export const alpha = 1;\n";
    const betaOriginal = "export const beta = 2;\n";
    await writeFile(alphaFile, alphaOriginal);
    await writeFile(betaFile, betaOriginal);

    assert.equal(runCommand("git", ["init"], tempDir).status, 0);
    assert.equal(
      runCommand("git", ["config", "user.email", "tester@example.com"], tempDir).status,
      0
    );
    assert.equal(runCommand("git", ["config", "user.name", "tester"], tempDir).status, 0);
    assert.equal(runCommand("git", ["add", "."], tempDir).status, 0);
    assert.equal(runCommand("git", ["commit", "-m", "init"], tempDir).status, 0);

    const result = runNodeScript(
      INTENT_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        TEST_CMD: `${NODE_BIN} -e "process.exit(0)"`,
        TEST_OUTPUT_LIMIT_CHARS: "20000",
        INTENT_MAX_ATTEMPTS: "1",
        INTENT_BASELINE_TESTS: "0",
        PROCESS_DRY_RUN: "0",
        ENFORCE_SCOPE: "1",
        PROMPT_BASE_FILE: path.join(TOOL_ROOT, "prompts/_base.md"),
        INTENT_PROMPT_FILE: path.join(TOOL_ROOT, "prompts/intent-header.md"),
        AI_AGENT_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');const file=process.env.AI_FILE_PATH;const stem=p.basename(file,'.ts');const out='// Intent: maintain '+stem+'\\n// Purpose: keep module focused\\n// Mappings: stem -> export\\nexport const '+stem+' = \\\"'+stem+'\\\";\\n';fs.writeFileSync(file,out);process.exit(0)"`
      },
      TOOL_ROOT
    );

    assert.equal(result.status, 0);
    const alphaAfter = await fs.readFile(alphaFile, "utf8");
    const betaAfter = await fs.readFile(betaFile, "utf8");
    assert.notEqual(alphaAfter, alphaOriginal);
    assert.notEqual(betaAfter, betaOriginal);
    assert.match(alphaAfter, /Intent:/);
    assert.match(betaAfter, /Intent:/);
  } finally {
    await cleanup();
  }
});

test("refactor flow scope guard allows bounded sibling production edits when enabled", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-refactor-scope-siblings-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    const mainFile = path.join(tempDir, "src/main.ts");
    const helperFile = path.join(tempDir, "src/helper.ts");
    const mainOriginal = 'export const main = "one two three four five six";\n';
    const helperOriginal = "export const helper = 2;\n";
    await writeFile(mainFile, mainOriginal);
    await writeFile(helperFile, helperOriginal);

    assert.equal(runCommand("git", ["init"], tempDir).status, 0);
    assert.equal(
      runCommand("git", ["config", "user.email", "tester@example.com"], tempDir).status,
      0
    );
    assert.equal(runCommand("git", ["config", "user.name", "tester"], tempDir).status, 0);
    assert.equal(runCommand("git", ["add", "."], tempDir).status, 0);
    assert.equal(runCommand("git", ["commit", "-m", "init"], tempDir).status, 0);

    const result = runNodeScript(
      REFACTOR_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        WORD_LIMIT: "4",
        REF_MAX_ATTEMPTS: "1",
        TEST_CMD: `${NODE_BIN} -e "process.exit(0)"`,
        TEST_OUTPUT_LIMIT_CHARS: "20000",
        PROCESS_DRY_RUN: "0",
        ENFORCE_SCOPE: "1",
        SCOPE_ALLOW_ADDITIONAL_FILES: "1",
        SCOPE_MAX_ADDITIONAL_FILES: "1",
        PROMPT_BASE_FILE: path.join(TOOL_ROOT, "prompts/_base.md"),
        REFACTOR_PROMPT_FILE: path.join(
          TOOL_ROOT,
          "prompts/refactor-word-limit.md"
        ),
        AI_AGENT_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');fs.writeFileSync(process.env.AI_FILE_PATH,'export const main = 1;\\n');fs.writeFileSync(p.join(process.cwd(),'src','helper.ts'),'export const helper = 9;\\n');process.exit(0)"`
      },
      TOOL_ROOT
    );

    assert.equal(result.status, 0);
    const mainAfter = await fs.readFile(mainFile, "utf8");
    const helperAfter = await fs.readFile(helperFile, "utf8");
    assert.notEqual(mainAfter, mainOriginal);
    assert.notEqual(helperAfter, helperOriginal);
    assert.match(mainAfter, /export const main = 1/);
    assert.match(helperAfter, /export const helper = 9/);
  } finally {
    await cleanup();
  }
});

test("refactor flow scope guard blocks large non-target line loss and rolls back attempt changes", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-refactor-scope-line-loss-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    const mainFile = path.join(tempDir, "src/main.ts");
    const helperFile = path.join(tempDir, "src/helper.ts");
    const mainOriginal = 'export const main = "one two three four five six";\n';
    const helperOriginal =
      "// ---\n// ---\n// ---\n// ---\n// ---\nexport const helper = 2;\n";
    await writeFile(mainFile, mainOriginal);
    await writeFile(helperFile, helperOriginal);

    assert.equal(runCommand("git", ["init"], tempDir).status, 0);
    assert.equal(
      runCommand("git", ["config", "user.email", "tester@example.com"], tempDir).status,
      0
    );
    assert.equal(runCommand("git", ["config", "user.name", "tester"], tempDir).status, 0);
    assert.equal(runCommand("git", ["add", "."], tempDir).status, 0);
    assert.equal(runCommand("git", ["commit", "-m", "init"], tempDir).status, 0);

    const result = runNodeScript(
      REFACTOR_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        WORD_LIMIT: "4",
        REF_MAX_ATTEMPTS: "1",
        TEST_CMD: `${NODE_BIN} -e "process.exit(0)"`,
        TEST_OUTPUT_LIMIT_CHARS: "20000",
        PROCESS_DRY_RUN: "0",
        ENFORCE_SCOPE: "1",
        SCOPE_ALLOW_ADDITIONAL_FILES: "1",
        SCOPE_MAX_ADDITIONAL_FILES: "1",
        SCOPE_MAX_NON_TARGET_LINE_LOSS: "2",
        PROMPT_BASE_FILE: path.join(TOOL_ROOT, "prompts/_base.md"),
        REFACTOR_PROMPT_FILE: path.join(
          TOOL_ROOT,
          "prompts/refactor-word-limit.md"
        ),
        AI_AGENT_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');fs.writeFileSync(process.env.AI_FILE_PATH,'export const main = 1;\\n');fs.writeFileSync(p.join(process.cwd(),'src','helper.ts'),'export const helper = 9;\\n');process.exit(0)"`
      },
      TOOL_ROOT
    );

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /scope line-loss violation/i);

    const mainAfter = await fs.readFile(mainFile, "utf8");
    const helperAfter = await fs.readFile(helperFile, "utf8");
    assert.equal(mainAfter, mainOriginal);
    assert.equal(helperAfter, helperOriginal);
  } finally {
    await cleanup();
  }
});

test("refactor flow scope guard blocks test edits and rolls back attempt changes", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-refactor-scope-test-edit-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    const mainFile = path.join(tempDir, "src/main.ts");
    const helperFile = path.join(tempDir, "src/helper.ts");
    const testFile = path.join(tempDir, "src/main.test.ts");
    const mainOriginal = 'export const main = "one two three four five six";\n';
    const helperOriginal = "export const helper = 2;\n";
    const testOriginal = "export const testValue = 3;\n";
    await writeFile(mainFile, mainOriginal);
    await writeFile(helperFile, helperOriginal);
    await writeFile(testFile, testOriginal);

    assert.equal(runCommand("git", ["init"], tempDir).status, 0);
    assert.equal(
      runCommand("git", ["config", "user.email", "tester@example.com"], tempDir).status,
      0
    );
    assert.equal(runCommand("git", ["config", "user.name", "tester"], tempDir).status, 0);
    assert.equal(runCommand("git", ["add", "."], tempDir).status, 0);
    assert.equal(runCommand("git", ["commit", "-m", "init"], tempDir).status, 0);

    const result = runNodeScript(
      REFACTOR_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        WORD_LIMIT: "4",
        REF_MAX_ATTEMPTS: "1",
        TEST_CMD: `${NODE_BIN} -e "process.exit(0)"`,
        TEST_OUTPUT_LIMIT_CHARS: "20000",
        PROCESS_DRY_RUN: "0",
        ENFORCE_SCOPE: "1",
        SCOPE_ALLOW_ADDITIONAL_FILES: "1",
        SCOPE_MAX_ADDITIONAL_FILES: "1",
        PROMPT_BASE_FILE: path.join(TOOL_ROOT, "prompts/_base.md"),
        REFACTOR_PROMPT_FILE: path.join(
          TOOL_ROOT,
          "prompts/refactor-word-limit.md"
        ),
        AI_AGENT_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');fs.writeFileSync(process.env.AI_FILE_PATH,'export const main = 1;\\n');fs.writeFileSync(p.join(process.cwd(),'src','helper.ts'),'export const helper = 9;\\n');fs.writeFileSync(p.join(process.cwd(),'src','main.test.ts'),'export const testValue = 99;\\n');process.exit(0)"`
      },
      TOOL_ROOT
    );

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /scope violation/i);

    const mainAfter = await fs.readFile(mainFile, "utf8");
    const helperAfter = await fs.readFile(helperFile, "utf8");
    const testAfter = await fs.readFile(testFile, "utf8");
    assert.equal(mainAfter, mainOriginal);
    assert.equal(helperAfter, helperOriginal);
    assert.equal(testAfter, testOriginal);
  } finally {
    await cleanup();
  }
});

test("refactor flow auto-commits each successful target-file refactor", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-refactor-auto-commit-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    const mainFile = path.join(tempDir, "src/main.ts");
    const mainOriginal = 'export const main = "one two three four five six";\n';
    await writeFile(mainFile, mainOriginal);

    assert.equal(runCommand("git", ["init"], tempDir).status, 0);
    assert.equal(
      runCommand("git", ["config", "user.email", "tester@example.com"], tempDir).status,
      0
    );
    assert.equal(runCommand("git", ["config", "user.name", "tester"], tempDir).status, 0);
    assert.equal(runCommand("git", ["add", "."], tempDir).status, 0);
    assert.equal(runCommand("git", ["commit", "-m", "init"], tempDir).status, 0);

    const result = runNodeScript(
      REFACTOR_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        WORD_LIMIT: "4",
        REF_MAX_ATTEMPTS: "1",
        TEST_CMD: `${NODE_BIN} -e "process.exit(0)"`,
        TEST_OUTPUT_LIMIT_CHARS: "20000",
        PROCESS_DRY_RUN: "0",
        ENFORCE_SCOPE: "1",
        AUTO_COMMIT_PER_FILE: "1",
        PRE_REFACTOR_DEAD_CODE: "off",
        PROMPT_BASE_FILE: path.join(TOOL_ROOT, "prompts/_base.md"),
        REFACTOR_PROMPT_FILE: path.join(
          TOOL_ROOT,
          "prompts/refactor-word-limit.md"
        ),
        AI_AGENT_CMD: `${NODE_BIN} -e "const fs=require('fs');fs.writeFileSync(process.env.AI_FILE_PATH,'export const main = 1;\\n');process.exit(0)"`
      },
      TOOL_ROOT
    );

    assert.equal(result.status, 0);
    const mainAfter = await fs.readFile(mainFile, "utf8");
    assert.notEqual(mainAfter, mainOriginal);

    const status = runCommand("git", ["status", "--short"], tempDir);
    assert.equal(status.status, 0);
    assert.equal(status.stdout.trim(), "");

    const commitCount = runCommand("git", ["rev-list", "--count", "HEAD"], tempDir);
    assert.equal(commitCount.status, 0);
    assert.equal(commitCount.stdout.trim(), "2");

    const latestMessage = runCommand("git", ["log", "-1", "--pretty=%s"], tempDir);
    assert.equal(latestMessage.status, 0);
    assert.match(
      latestMessage.stdout.trim(),
      /^refactor\(word-limit\): src\/main\.ts \d+->\d+$/
    );
  } finally {
    await cleanup();
  }
});

test("refactor flow safe dead-code prepass removes deterministic unused code and stays idempotent", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-refactor-dead-code-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    await writeFile(
      path.join(tempDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "CommonJS",
            strict: true,
            skipLibCheck: true
          },
          include: ["src/**/*.ts"]
        },
        null,
        2
      ) + "\n"
    );

    const mainFile = path.join(tempDir, "src/main.ts");
    const mainOriginal = [
      'import { readFileSync } from "node:fs";',
      "",
      "export function value(): number {",
      "  let unusedCounter: number;",
      "  return 1;",
      "}",
      ""
    ].join("\n");
    await writeFile(mainFile, mainOriginal);

    const env = {
      REPO_ROOT: tempDir,
      TARGETS: "src",
      EXT: ".ts",
      IGNORE: "node_modules,dist,.git",
      WORD_LIMIT: "999",
      REF_MAX_ATTEMPTS: "1",
      TEST_CMD: `${NODE_BIN} -e "process.exit(0)"`,
      TEST_OUTPUT_LIMIT_CHARS: "20000",
      PROCESS_DRY_RUN: "0",
      ENFORCE_SCOPE: "0",
      PRE_REFACTOR_DEAD_CODE: "safe",
      PROMPT_BASE_FILE: path.join(TOOL_ROOT, "prompts/_base.md"),
      REFACTOR_PROMPT_FILE: path.join(TOOL_ROOT, "prompts/refactor-word-limit.md"),
      AI_AGENT_CMD: `${NODE_BIN} -e "process.exit(0)"`
    };

    const firstRun = runNodeScript(REFACTOR_SCRIPT, env, TOOL_ROOT);
    assert.equal(firstRun.status, 0);
    assert.match(firstRun.stdout, /\[prepass\] applied/i);

    const afterFirstRun = await fs.readFile(mainFile, "utf8");
    assert.match(afterFirstRun, /export function value/);
    assert.doesNotMatch(afterFirstRun, /readFileSync/);
    assert.doesNotMatch(afterFirstRun, /unusedCounter/);

    const secondRun = runNodeScript(REFACTOR_SCRIPT, env, TOOL_ROOT);
    assert.equal(secondRun.status, 0);
    assert.match(secondRun.stdout, /no safe dead code detected/i);

    const afterSecondRun = await fs.readFile(mainFile, "utf8");
    assert.equal(afterSecondRun, afterFirstRun);
  } finally {
    await cleanup();
  }
});

test("increase coverage flow blocks production edits and rolls back attempt", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-coverage-scope-guard-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    const mainFile = path.join(tempDir, "src/main.ts");
    const testFile = path.join(tempDir, "src/main.test.ts");
    const mainOriginal = "export const main = 1;\n";
    const testOriginal = "// COVERAGE_40\n";
    await writeFile(mainFile, mainOriginal);
    await writeFile(testFile, testOriginal);

    assert.equal(runCommand("git", ["init"], tempDir).status, 0);
    assert.equal(
      runCommand("git", ["config", "user.email", "tester@example.com"], tempDir).status,
      0
    );
    assert.equal(runCommand("git", ["config", "user.name", "tester"], tempDir).status, 0);
    assert.equal(runCommand("git", ["add", "."], tempDir).status, 0);
    assert.equal(runCommand("git", ["commit", "-m", "init"], tempDir).status, 0);

    const result = runNodeScript(
      COVERAGE_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        FAIL_FAST: "1",
        COV_MAX_ATTEMPTS: "1",
        COVERAGE_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');const file=p.join(process.cwd(),'src','main.test.ts');const text=fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';const pct=text.includes('COVERAGE_100')?100:40;const summary={total:{lines:{pct}},'src/main.ts':{lines:{total:10,covered:Math.round(pct/10),pct}}};fs.mkdirSync(p.join(process.cwd(),'coverage'),{recursive:true});fs.writeFileSync(p.join(process.cwd(),'coverage','coverage-summary.json'),JSON.stringify(summary));process.exit(0)"`,
        COVERAGE_SUMMARY_FILE: "coverage/coverage-summary.json",
        COVERAGE_TARGET_PCT: "100",
        COVERAGE_MIN_DELTA: "0.1",
        COV_SCOPE_MAX_TEST_FILES: "3",
        COVERAGE_OUTPUT_LIMIT_CHARS: "20000",
        PROCESS_DRY_RUN: "0",
        ENFORCE_SCOPE: "1",
        COVERAGE_PROMPT_FILE: path.join(TOOL_ROOT, "prompts/increase-coverage.md"),
        AI_AGENT_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');fs.writeFileSync(process.env.AI_FILE_PATH,'export const main = 999;\\n');fs.writeFileSync(p.join(process.cwd(),'src','main.test.ts'),'// COVERAGE_100\\n');process.exit(0)"`
      },
      TOOL_ROOT
    );

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /scope violation/i);

    const mainAfter = await fs.readFile(mainFile, "utf8");
    const testAfter = await fs.readFile(testFile, "utf8");
    assert.equal(mainAfter, mainOriginal);
    assert.equal(testAfter, testOriginal);
  } finally {
    await cleanup();
  }
});

test("increase coverage flow accepts test-only edit when target coverage increases", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-coverage-success-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    const mainFile = path.join(tempDir, "src/main.ts");
    const testFile = path.join(tempDir, "src/main.test.ts");
    const mainOriginal = "export const main = 1;\n";
    const testOriginal = "// COVERAGE_40\n";
    await writeFile(mainFile, mainOriginal);
    await writeFile(testFile, testOriginal);

    assert.equal(runCommand("git", ["init"], tempDir).status, 0);
    assert.equal(
      runCommand("git", ["config", "user.email", "tester@example.com"], tempDir).status,
      0
    );
    assert.equal(runCommand("git", ["config", "user.name", "tester"], tempDir).status, 0);
    assert.equal(runCommand("git", ["add", "."], tempDir).status, 0);
    assert.equal(runCommand("git", ["commit", "-m", "init"], tempDir).status, 0);

    const result = runNodeScript(
      COVERAGE_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        FAIL_FAST: "1",
        COV_MAX_ATTEMPTS: "1",
        COVERAGE_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');const file=p.join(process.cwd(),'src','main.test.ts');const text=fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';const pct=text.includes('COVERAGE_100')?100:40;const summary={total:{lines:{pct}},'src/main.ts':{lines:{total:10,covered:Math.round(pct/10),pct}}};fs.mkdirSync(p.join(process.cwd(),'coverage'),{recursive:true});fs.writeFileSync(p.join(process.cwd(),'coverage','coverage-summary.json'),JSON.stringify(summary));process.exit(0)"`,
        COVERAGE_SUMMARY_FILE: "coverage/coverage-summary.json",
        COVERAGE_TARGET_PCT: "100",
        COVERAGE_MIN_DELTA: "0.1",
        COV_SCOPE_MAX_TEST_FILES: "3",
        COVERAGE_OUTPUT_LIMIT_CHARS: "20000",
        PROCESS_DRY_RUN: "0",
        ENFORCE_SCOPE: "1",
        COVERAGE_PROMPT_FILE: path.join(TOOL_ROOT, "prompts/increase-coverage.md"),
        AI_AGENT_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');fs.writeFileSync(p.join(process.cwd(),'src','main.test.ts'),'// COVERAGE_100\\n');process.exit(0)"`
      },
      TOOL_ROOT
    );

    assert.equal(result.status, 0);
    assert.match(result.stdout, /coverage increased/i);
    const mainAfter = await fs.readFile(mainFile, "utf8");
    const testAfter = await fs.readFile(testFile, "utf8");
    assert.equal(mainAfter, mainOriginal);
    assert.notEqual(testAfter, testOriginal);
    assert.match(testAfter, /COVERAGE_100/);
  } finally {
    await cleanup();
  }
});

test("increase coverage flow rejects artifact-only edits and rolls back attempt", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-coverage-artifact-only-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    const mainFile = path.join(tempDir, "src/main.ts");
    const testFile = path.join(tempDir, "src/main.test.ts");
    const mainOriginal = "export const main = 1;\n";
    const testOriginal = "// COVERAGE_40\n";
    await writeFile(mainFile, mainOriginal);
    await writeFile(testFile, testOriginal);

    assert.equal(runCommand("git", ["init"], tempDir).status, 0);
    assert.equal(
      runCommand("git", ["config", "user.email", "tester@example.com"], tempDir).status,
      0
    );
    assert.equal(runCommand("git", ["config", "user.name", "tester"], tempDir).status, 0);
    assert.equal(runCommand("git", ["add", "."], tempDir).status, 0);
    assert.equal(runCommand("git", ["commit", "-m", "init"], tempDir).status, 0);

    const result = runNodeScript(
      COVERAGE_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        FAIL_FAST: "1",
        COV_MAX_ATTEMPTS: "1",
        COVERAGE_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');const file=p.join(process.cwd(),'src','main.test.ts');const text=fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';const pct=text.includes('COVERAGE_100')?100:40;const summary={total:{lines:{pct}},'src/main.ts':{lines:{total:10,covered:Math.round(pct/10),pct}}};fs.mkdirSync(p.join(process.cwd(),'coverage'),{recursive:true});fs.writeFileSync(p.join(process.cwd(),'coverage','coverage-summary.json'),JSON.stringify(summary));process.exit(0)"`,
        COVERAGE_SUMMARY_FILE: "coverage/coverage-summary.json",
        COVERAGE_TARGET_PCT: "100",
        COVERAGE_MIN_DELTA: "0.1",
        COV_SCOPE_MAX_TEST_FILES: "3",
        COVERAGE_OUTPUT_LIMIT_CHARS: "20000",
        PROCESS_DRY_RUN: "0",
        ENFORCE_SCOPE: "1",
        COVERAGE_PROMPT_FILE: path.join(TOOL_ROOT, "prompts/increase-coverage.md"),
        AI_AGENT_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');fs.mkdirSync(p.join(process.cwd(),'coverage'),{recursive:true});fs.writeFileSync(p.join(process.cwd(),'coverage','coverage-summary.json'),JSON.stringify({total:{lines:{pct:99}}}));process.exit(0)"`
      },
      TOOL_ROOT
    );

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /failed files:\s*1/i);
    assert.equal(await fs.readFile(mainFile, "utf8"), mainOriginal);
    assert.equal(await fs.readFile(testFile, "utf8"), testOriginal);
  } finally {
    await cleanup();
  }
});

test("increase coverage flow requires ENFORCE_SCOPE=1", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-coverage-enforce-scope-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    await writeFile(path.join(tempDir, "src/main.ts"), "export const main = 1;\n");

    const result = runNodeScript(
      COVERAGE_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        PROCESS_DRY_RUN: "1",
        ENFORCE_SCOPE: "0",
        COVERAGE_PROMPT_FILE: path.join(TOOL_ROOT, "prompts/increase-coverage.md")
      },
      TOOL_ROOT
    );

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /increase-coverage requires ENFORCE_SCOPE=1/i);
  } finally {
    await cleanup();
  }
});

test("increase coverage flow fails when no production files are discovered", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-coverage-no-targets-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    await writeFile(path.join(tempDir, "src/main.test.ts"), "export const value = 1;\n");

    const result = runNodeScript(
      COVERAGE_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        PROCESS_DRY_RUN: "1",
        ENFORCE_SCOPE: "1",
        COVERAGE_PROMPT_FILE: path.join(TOOL_ROOT, "prompts/increase-coverage.md")
      },
      TOOL_ROOT
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /no production files found under TARGETS/i);
  } finally {
    await cleanup();
  }
});

test("increase coverage flow fails fast when summary has no per-file entries", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-coverage-no-per-file-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    const mainFile = path.join(tempDir, "src/main.ts");
    const testFile = path.join(tempDir, "src/main.test.ts");
    const testOriginal = "// baseline\n";
    await writeFile(mainFile, "export const main = 1;\n");
    await writeFile(testFile, testOriginal);

    assert.equal(runCommand("git", ["init"], tempDir).status, 0);
    assert.equal(
      runCommand("git", ["config", "user.email", "tester@example.com"], tempDir).status,
      0
    );
    assert.equal(runCommand("git", ["config", "user.name", "tester"], tempDir).status, 0);
    assert.equal(runCommand("git", ["add", "."], tempDir).status, 0);
    assert.equal(runCommand("git", ["commit", "-m", "init"], tempDir).status, 0);

    const result = runNodeScript(
      COVERAGE_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        FAIL_FAST: "1",
        COV_MAX_ATTEMPTS: "1",
        COVERAGE_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');const summary={total:{lines:{pct:80}}};fs.mkdirSync(p.join(process.cwd(),'coverage'),{recursive:true});fs.writeFileSync(p.join(process.cwd(),'coverage','coverage-summary.json'),JSON.stringify(summary));process.exit(0)"`,
        COVERAGE_SUMMARY_FILE: "coverage/coverage-summary.json",
        COVERAGE_TARGET_PCT: "80",
        COVERAGE_MIN_DELTA: "0.1",
        COV_SCOPE_MAX_TEST_FILES: "3",
        COVERAGE_OUTPUT_LIMIT_CHARS: "20000",
        PROCESS_DRY_RUN: "0",
        ENFORCE_SCOPE: "1",
        COVERAGE_PROMPT_FILE: path.join(TOOL_ROOT, "prompts/increase-coverage.md"),
        AI_AGENT_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');fs.writeFileSync(p.join(process.cwd(),'src','main.test.ts'),'// SHOULD_NOT_RUN\\n');process.exit(0)"`
      },
      TOOL_ROOT
    );

    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      /coverage summary contains no per-file entries for selected targets/i
    );
    assert.equal(await fs.readFile(testFile, "utf8"), testOriginal);
  } finally {
    await cleanup();
  }
});

test("increase coverage flow stops when baseline coverage command fails", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-coverage-baseline-fail-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    await writeFile(path.join(tempDir, "src/main.ts"), "export const main = 1;\n");
    await writeFile(path.join(tempDir, "src/main.test.ts"), "// baseline\n");

    assert.equal(runCommand("git", ["init"], tempDir).status, 0);
    assert.equal(
      runCommand("git", ["config", "user.email", "tester@example.com"], tempDir).status,
      0
    );
    assert.equal(runCommand("git", ["config", "user.name", "tester"], tempDir).status, 0);
    assert.equal(runCommand("git", ["add", "."], tempDir).status, 0);
    assert.equal(runCommand("git", ["commit", "-m", "init"], tempDir).status, 0);

    const result = runNodeScript(
      COVERAGE_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        FAIL_FAST: "1",
        COV_MAX_ATTEMPTS: "1",
        COVERAGE_CMD: `${NODE_BIN} -e "console.error('coverage baseline failed');process.exit(2)"`,
        COVERAGE_SUMMARY_FILE: "coverage/coverage-summary.json",
        COVERAGE_TARGET_PCT: "100",
        COVERAGE_MIN_DELTA: "0.1",
        COV_SCOPE_MAX_TEST_FILES: "3",
        COVERAGE_OUTPUT_LIMIT_CHARS: "20000",
        PROCESS_DRY_RUN: "0",
        ENFORCE_SCOPE: "1",
        COVERAGE_PROMPT_FILE: path.join(TOOL_ROOT, "prompts/increase-coverage.md"),
        AI_AGENT_CMD: `${NODE_BIN} -e "process.exit(0)"`
      },
      TOOL_ROOT
    );

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /baseline coverage command failed/i);
    assert.match(result.stderr, /coverage baseline failed/i);
  } finally {
    await cleanup();
  }
});

test("increase coverage flow runs opportunistic mode when all files already meet target", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-coverage-already-met-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    const mainFile = path.join(tempDir, "src/main.ts");
    const testFile = path.join(tempDir, "src/main.test.ts");
    const mainOriginal = "export const main = 1;\n";
    await writeFile(mainFile, mainOriginal);
    await writeFile(testFile, "// COVERAGE_85\n");

    assert.equal(runCommand("git", ["init"], tempDir).status, 0);
    assert.equal(
      runCommand("git", ["config", "user.email", "tester@example.com"], tempDir).status,
      0
    );
    assert.equal(runCommand("git", ["config", "user.name", "tester"], tempDir).status, 0);
    assert.equal(runCommand("git", ["add", "."], tempDir).status, 0);
    assert.equal(runCommand("git", ["commit", "-m", "init"], tempDir).status, 0);

    const result = runNodeScript(
      COVERAGE_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        FAIL_FAST: "1",
        COV_MAX_ATTEMPTS: "1",
        COVERAGE_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');const file=p.join(process.cwd(),'src','main.test.ts');const text=fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';let pct=85;if(text.includes('COVERAGE_86'))pct=86;const summary={total:{lines:{pct}},'src/main.ts':{lines:{total:10,covered:Math.round(pct/10),pct}}};fs.mkdirSync(p.join(process.cwd(),'coverage'),{recursive:true});fs.writeFileSync(p.join(process.cwd(),'coverage','coverage-summary.json'),JSON.stringify(summary));process.exit(0)"`,
        COVERAGE_SUMMARY_FILE: "coverage/coverage-summary.json",
        COVERAGE_TARGET_PCT: "80",
        COVERAGE_MIN_DELTA: "0.1",
        COV_SCOPE_MAX_TEST_FILES: "3",
        COVERAGE_OUTPUT_LIMIT_CHARS: "20000",
        PROCESS_DRY_RUN: "0",
        ENFORCE_SCOPE: "1",
        COVERAGE_PROMPT_FILE: path.join(TOOL_ROOT, "prompts/increase-coverage.md"),
        AI_AGENT_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');fs.writeFileSync(p.join(process.cwd(),'src','main.test.ts'),'// COVERAGE_86\\n');process.exit(0)"`
      },
      TOOL_ROOT
    );

    assert.equal(result.status, 0);
    assert.match(
      result.stdout,
      /opportunistic increase on src\/main\.ts \(85\.00% -> >=85\.10%\)/i
    );
    assert.match(result.stdout, /\[ok\] src\/main\.ts coverage increased to 86\.00%/i);
    assert.equal(await fs.readFile(mainFile, "utf8"), mainOriginal);
    assert.match(await fs.readFile(testFile, "utf8"), /COVERAGE_86/);
  } finally {
    await cleanup();
  }
});

test("increase coverage flow exits when all files are at 100 percent", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-coverage-all-hundred-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    await writeFile(path.join(tempDir, "src/main.ts"), "export const main = 1;\n");
    await writeFile(path.join(tempDir, "src/main.test.ts"), "// baseline\n");

    assert.equal(runCommand("git", ["init"], tempDir).status, 0);
    assert.equal(
      runCommand("git", ["config", "user.email", "tester@example.com"], tempDir).status,
      0
    );
    assert.equal(runCommand("git", ["config", "user.name", "tester"], tempDir).status, 0);
    assert.equal(runCommand("git", ["add", "."], tempDir).status, 0);
    assert.equal(runCommand("git", ["commit", "-m", "init"], tempDir).status, 0);

    const result = runNodeScript(
      COVERAGE_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        FAIL_FAST: "1",
        COV_MAX_ATTEMPTS: "1",
        COVERAGE_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');const summary={total:{lines:{pct:100}},'src/main.ts':{lines:{total:10,covered:10,pct:100}}};fs.mkdirSync(p.join(process.cwd(),'coverage'),{recursive:true});fs.writeFileSync(p.join(process.cwd(),'coverage','coverage-summary.json'),JSON.stringify(summary));process.exit(0)"`,
        COVERAGE_SUMMARY_FILE: "coverage/coverage-summary.json",
        COVERAGE_TARGET_PCT: "80",
        COVERAGE_MIN_DELTA: "0.1",
        COV_SCOPE_MAX_TEST_FILES: "3",
        COVERAGE_OUTPUT_LIMIT_CHARS: "20000",
        PROCESS_DRY_RUN: "0",
        ENFORCE_SCOPE: "1",
        COVERAGE_PROMPT_FILE: path.join(TOOL_ROOT, "prompts/increase-coverage.md"),
        AI_AGENT_CMD: `${NODE_BIN} -e "process.exit(1)"`
      },
      TOOL_ROOT
    );

    assert.equal(result.status, 0);
    assert.match(
      result.stdout,
      /already at or above 80\.00% coverage and all files are above 95\.00% \(treated as converged\)/i
    );
  } finally {
    await cleanup();
  }
});

test("increase coverage flow treats >95 percent as converged in opportunistic mode", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-coverage-converged-95-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    const mainFile = path.join(tempDir, "src/main.ts");
    const testFile = path.join(tempDir, "src/main.test.ts");
    const testOriginal = "// BASELINE_99_95\n";
    await writeFile(mainFile, "export const main = 1;\n");
    await writeFile(testFile, testOriginal);

    assert.equal(runCommand("git", ["init"], tempDir).status, 0);
    assert.equal(
      runCommand("git", ["config", "user.email", "tester@example.com"], tempDir).status,
      0
    );
    assert.equal(runCommand("git", ["config", "user.name", "tester"], tempDir).status, 0);
    assert.equal(runCommand("git", ["add", "."], tempDir).status, 0);
    assert.equal(runCommand("git", ["commit", "-m", "init"], tempDir).status, 0);

    const result = runNodeScript(
      COVERAGE_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        FAIL_FAST: "1",
        COV_MAX_ATTEMPTS: "1",
        COVERAGE_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');const summary={total:{lines:{pct:99.95}},'src/main.ts':{lines:{total:10,covered:10,pct:99.95}}};fs.mkdirSync(p.join(process.cwd(),'coverage'),{recursive:true});fs.writeFileSync(p.join(process.cwd(),'coverage','coverage-summary.json'),JSON.stringify(summary));process.exit(0)"`,
        COVERAGE_SUMMARY_FILE: "coverage/coverage-summary.json",
        COVERAGE_TARGET_PCT: "80",
        COVERAGE_MIN_DELTA: "0.1",
        COV_SCOPE_MAX_TEST_FILES: "3",
        COVERAGE_OUTPUT_LIMIT_CHARS: "20000",
        PROCESS_DRY_RUN: "0",
        ENFORCE_SCOPE: "1",
        COVERAGE_PROMPT_FILE: path.join(TOOL_ROOT, "prompts/increase-coverage.md"),
        AI_AGENT_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');fs.writeFileSync(p.join(process.cwd(),'src','main.test.ts'),'// SHOULD_NOT_RUN\\n');process.exit(0)"`
      },
      TOOL_ROOT
    );

    assert.equal(result.status, 0);
    assert.match(
      result.stdout,
      /already at or above 80\.00% coverage and all files are above 95\.00% \(treated as converged\)/i
    );
    assert.equal(await fs.readFile(testFile, "utf8"), testOriginal);
    assert.doesNotMatch(result.stdout, /opportunistic increase on/i);
  } finally {
    await cleanup();
  }
});

test("increase coverage flow keeps opportunistic mode at exactly 95 percent", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-coverage-opportunistic-95-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    const mainFile = path.join(tempDir, "src/main.ts");
    const testFile = path.join(tempDir, "src/main.test.ts");
    await writeFile(mainFile, "export const main = 1;\n");
    await writeFile(testFile, "// COVERAGE_95\n");

    assert.equal(runCommand("git", ["init"], tempDir).status, 0);
    assert.equal(
      runCommand("git", ["config", "user.email", "tester@example.com"], tempDir).status,
      0
    );
    assert.equal(runCommand("git", ["config", "user.name", "tester"], tempDir).status, 0);
    assert.equal(runCommand("git", ["add", "."], tempDir).status, 0);
    assert.equal(runCommand("git", ["commit", "-m", "init"], tempDir).status, 0);

    const result = runNodeScript(
      COVERAGE_SCRIPT,
      {
        REPO_ROOT: tempDir,
        TARGETS: "src",
        EXT: ".ts",
        IGNORE: "node_modules,dist,.git",
        FAIL_FAST: "1",
        COV_MAX_ATTEMPTS: "1",
        COVERAGE_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');const file=p.join(process.cwd(),'src','main.test.ts');const text=fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';let pct=95;if(text.includes('COVERAGE_95_2'))pct=95.2;const summary={total:{lines:{pct}},'src/main.ts':{lines:{total:10,covered:10,pct}}};fs.mkdirSync(p.join(process.cwd(),'coverage'),{recursive:true});fs.writeFileSync(p.join(process.cwd(),'coverage','coverage-summary.json'),JSON.stringify(summary));process.exit(0)"`,
        COVERAGE_SUMMARY_FILE: "coverage/coverage-summary.json",
        COVERAGE_TARGET_PCT: "80",
        COVERAGE_MIN_DELTA: "0.1",
        COV_SCOPE_MAX_TEST_FILES: "3",
        COVERAGE_OUTPUT_LIMIT_CHARS: "20000",
        PROCESS_DRY_RUN: "0",
        ENFORCE_SCOPE: "1",
        COVERAGE_PROMPT_FILE: path.join(TOOL_ROOT, "prompts/increase-coverage.md"),
        AI_AGENT_CMD: `${NODE_BIN} -e "const fs=require('fs');const p=require('path');fs.writeFileSync(p.join(process.cwd(),'src','main.test.ts'),'// COVERAGE_95_2\\n');process.exit(0)"`
      },
      TOOL_ROOT
    );

    assert.equal(result.status, 0);
    assert.match(
      result.stdout,
      /opportunistic increase on src\/main\.ts \(95\.00% -> >=95\.10%\)/i
    );
    assert.match(result.stdout, /\[ok\] src\/main\.ts coverage increased to 95\.20%/i);
  } finally {
    await cleanup();
  }
});

test("apply intent header exits with fatal error when AI_FILE_PATH is missing", () => {
  const result = runNodeScript(
    APPLY_INTENT_HEADER_SCRIPT,
    {
      AI_FILE_PATH: "",
      PROCESS_DRY_RUN: "1"
    },
    TOOL_ROOT
  );

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /\[fatal\] AI_FILE_PATH is required \(this script is run per file\)\./
  );
});

test("apply intent header requires AI_AGENT_CMD when not in dry run mode", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-apply-intent-requires-cmd-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    const filePath = path.join(tempDir, "src/main.ts");
    await writeFile(filePath, "export const main = 1;\n");

    const result = runNodeScript(
      APPLY_INTENT_HEADER_SCRIPT,
      {
        REPO_ROOT: tempDir,
        AI_FILE_PATH: filePath,
        AI_AGENT_CMD: "",
        PROCESS_DRY_RUN: "0"
      },
      TOOL_ROOT
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /\[fatal\] AI_AGENT_CMD is required\./);
  } finally {
    await cleanup();
  }
});

test("apply intent header dry-run resolves prompt path from repo cwd and renders relpath", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-apply-intent-dry-run-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    await writeFile(path.join(tempDir, "src/main.ts"), "export const main = 1;\n");
    await writeFile(
      path.join(tempDir, "prompts/custom-intent.md"),
      "FILE={{FILE_RELPATH}}\nNAME={{FILE_NAME}}\n"
    );

    const result = runNodeScript(
      APPLY_INTENT_HEADER_SCRIPT,
      {
        REPO_ROOT: tempDir,
        AI_FILE_PATH: "src/main.ts",
        INTENT_PROMPT_FILE: "prompts/custom-intent.md",
        AI_AGENT_CMD: "",
        PROCESS_DRY_RUN: "1"
      },
      TOOL_ROOT
    );

    assert.equal(result.status, 0);
    assert.match(result.stdout, /\[intent\] src\/main\.ts/);
    assert.match(result.stdout, /\[dry-run\] echo /);
    assert.match(result.stdout, /FILE=src\/main\.ts/);
    assert.match(result.stdout, /NAME=main\.ts/);
  } finally {
    await cleanup();
  }
});

test("apply intent header exits with agent command status when command fails", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-apply-intent-exit-code-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    const filePath = path.join(tempDir, "src/main.ts");
    await writeFile(filePath, "export const main = 1;\n");

    const result = runNodeScript(
      APPLY_INTENT_HEADER_SCRIPT,
      {
        REPO_ROOT: tempDir,
        AI_FILE_PATH: "src/main.ts",
        PROCESS_DRY_RUN: "0",
        AI_AGENT_CMD: `${NODE_BIN} -e "process.exit(7)"`
      },
      TOOL_ROOT
    );

    assert.equal(result.status, 7);
    assert.match(result.stdout, /\[intent\] src\/main\.ts/);
  } finally {
    await cleanup();
  }
});

test("apply intent header succeeds in non-dry-run and passes rendered prompt to agent env", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-apply-intent-success-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    await writeFile(path.join(tempDir, "src/main.ts"), "export const main = 1;\n");
    await writeFile(
      path.join(tempDir, "prompts/custom-intent.md"),
      "REL={{FILE_RELPATH}}\nTEST={{TEST_CMD}}\nATTEMPT={{ATTEMPT}}/{{MAX_ATTEMPTS}}\n"
    );
    const captureFile = path.join(tempDir, "agent-capture.json");

    const result = runNodeScript(
      APPLY_INTENT_HEADER_SCRIPT,
      {
        REPO_ROOT: tempDir,
        AI_FILE_PATH: "src/main.ts",
        INTENT_PROMPT_FILE: " prompts/custom-intent.md ",
        PROCESS_DRY_RUN: "0",
        TEST_CMD: "make test",
        CAPTURE_FILE: captureFile,
        AI_AGENT_CMD: `${NODE_BIN} -e "const fs=require('fs');const payload=[process.env.AI_FILE_PATH,process.env.AI_FILE_RELPATH,process.env.AI_PROMPT];fs.writeFileSync(process.env.CAPTURE_FILE,JSON.stringify(payload));process.exit(0)"`
      },
      TOOL_ROOT
    );

    assert.equal(result.status, 0);
    assert.match(result.stdout, /\[intent\] src\/main\.ts/);

    const [capturedFilePath, capturedRelpath, capturedPrompt] = JSON.parse(
      await fs.readFile(captureFile, "utf8")
    );
    const normalizedFilePath = String(capturedFilePath).split(path.sep).join("/");
    const normalizedRelpath = String(capturedRelpath).split(path.sep).join("/");
    assert.match(normalizedFilePath, /src\/main\.ts$/);
    assert.match(normalizedRelpath, /src\/main\.ts$/);
    assert.match(capturedPrompt, /REL=.*src\/main\.ts/);
    assert.match(capturedPrompt, /TEST=make test/);
    assert.match(capturedPrompt, /ATTEMPT=1\/1/);
  } finally {
    await cleanup();
  }
});

test("apply intent header exits with fatal error when prompt file is missing", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-apply-intent-missing-prompt-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  };

  try {
    await writeFile(path.join(tempDir, "src/main.ts"), "export const main = 1;\n");

    const result = runNodeScript(
      APPLY_INTENT_HEADER_SCRIPT,
      {
        REPO_ROOT: tempDir,
        AI_FILE_PATH: "src/main.ts",
        INTENT_PROMPT_FILE: "prompts/does-not-exist.md",
        PROCESS_DRY_RUN: "1"
      },
      TOOL_ROOT
    );

    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout, /\[intent\]/);
    assert.match(result.stderr, /\[fatal\].*ENOENT/i);
    assert.match(result.stderr, /prompts[\\/]does-not-exist\.md/);
  } finally {
    await cleanup();
  }
});
