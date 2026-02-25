const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

const TOOL_ROOT = path.resolve(__dirname, "..");
const DIST = path.join(TOOL_ROOT, "dist", "processes");

const deadCodePlanner = require(path.join(
  DIST,
  "refactorWordLimitDeadCodeEditPlanner.js"
));
const deadCodeHelpers = require(path.join(
  DIST,
  "refactorWordLimitDeadCodeHelpers.js"
));
const prepassModule = require(path.join(DIST, "refactorWordLimitPrepass.js"));
const autoCommitModule = require(path.join(
  DIST,
  "refactorWordLimitCandidateAutoCommit.js"
));
const coverageCore = require(path.join(DIST, "increaseCoverageCoverage.js"));
const coverageCandidateModule = require(path.join(
  DIST,
  "increaseCoverageCandidate.js"
));

const SHARED_MODULE_PATH = path.join(DIST, "shared.js");
const DEAD_CODE_MODULE_PATH = path.join(DIST, "refactorWordLimitDeadCode.js");
const FILE_STATE_MODULE_PATH = path.join(DIST, "refactorWordLimitFileState.js");
const TEMPLATE_MODULE_PATH = path.join(TOOL_ROOT, "dist", "template.js");
const COVERAGE_HELPERS_MODULE_PATH = path.join(
  DIST,
  "increaseCoverageCandidateHelpers.js"
);
const COVERAGE_TYPES_MODULE_PATH = path.join(DIST, "increaseCoverageTypes.js");
const APPLY_INTENT_HEADER_MODULE_PATH = path.join(DIST, "applyIntentHeader.js");

function serial(name, fn) {
  return test(name, { concurrency: false }, fn);
}

function patchModule(modulePath, patch) {
  const moduleExports = require(modulePath);
  const originals = new Map();
  for (const [key, value] of Object.entries(patch)) {
    const descriptor = Object.getOwnPropertyDescriptor(moduleExports, key);
    originals.set(key, descriptor);
    Object.defineProperty(moduleExports, key, {
      configurable: true,
      enumerable: descriptor?.enumerable ?? true,
      writable: true,
      value
    });
  }
  return () => {
    for (const [key, descriptor] of originals.entries()) {
      if (descriptor) {
        Object.defineProperty(moduleExports, key, descriptor);
      } else {
        delete moduleExports[key];
      }
    }
  };
}

async function withPatches(patches, fn) {
  const restores = patches.map(([modulePath, patch]) => patchModule(modulePath, patch));
  try {
    return await fn();
  } finally {
    for (let index = restores.length - 1; index >= 0; index -= 1) {
      restores[index]();
    }
  }
}

function applyEnv(overrides) {
  const snapshot = { ...process.env };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete process.env[key];
      continue;
    }
    process.env[key] = value;
  }
  return () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in snapshot)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, snapshot);
  };
}

async function loadFreshModule(modulePath) {
  delete require.cache[require.resolve(modulePath)];
  require(modulePath);
  await new Promise((resolve) => setImmediate(resolve));
}

function createSourceFile(text) {
  return ts.createSourceFile(
    "sample.ts",
    text,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.TS
  );
}

function applyEdit(text, edit) {
  return `${text.slice(0, edit.start)}${edit.replacement}${text.slice(edit.end)}`;
}

function createDiagnostic(code, text, marker) {
  const start = text.indexOf(marker);
  assert.notEqual(start, -1, `marker not found: ${marker}`);
  return { code, start };
}

function createPrepassOptions(overrides = {}) {
  return {
    cwd: "/tmp/refactor-prepass",
    dryRun: false,
    preRefactorDeadCodeMode: "safe",
    testCommand: "echo ok",
    testOutputLimitChars: 20000,
    autoCommitPerFile: false,
    ...overrides
  };
}

function createAutoCommitInput(overrides = {}) {
  return {
    options: { cwd: "/tmp/repo", autoCommitPerFile: true },
    scopeGuard: { cwd: "/tmp/repo" },
    attemptScopeSnapshot: new Set(),
    targetFilePath: "/tmp/repo/src/main.ts",
    beforeContent: "before",
    relPath: "src/main.ts",
    beforeCount: 40,
    afterCount: 20,
    allowedRelPaths: null,
    targetRelPath: "src/main.ts",
    fileWasEdited: true,
    ...overrides
  };
}

function createCoverageOptions(overrides = {}) {
  return {
    cwd: "/tmp/repo",
    dryRun: false,
    agentCommand: "echo {prompt}",
    promptTemplate: "prompt",
    coverageCommand: "echo coverage",
    coverageSummaryFile: "coverage/coverage-summary.json",
    coverageScopeAllowFiles: ["coverage/coverage-summary.json"],
    coverageOutputLimitChars: 20000,
    coverageTargetPct: 60,
    minCoverageDelta: 0.5,
    maxAttempts: 1,
    scopeMaxTestFiles: 2,
    ...overrides
  };
}

function createCoverageCandidate(overrides = {}) {
  return {
    filePath: "/tmp/repo/src/main.ts",
    baselineCoveragePct: 40,
    ...overrides
  };
}

serial("buildSafeEditForDiagnostic returns null when diagnostic start is missing", () => {
  const sourceText = "export const value = 1;\n";
  const sourceFile = createSourceFile(sourceText);
  const edit = deadCodePlanner.buildSafeEditForDiagnostic(
    { code: deadCodeHelpers.UNUSED_DECLARATION_CODE },
    sourceFile
  );
  assert.equal(edit, null);
});

serial("buildSafeEditForDiagnostic removes whole unused import declaration", () => {
  const sourceText = 'import { unused } from "pkg";\nexport const value = 1;\n';
  const sourceFile = createSourceFile(sourceText);
  const diagnostic = createDiagnostic(
    deadCodeHelpers.UNUSED_IMPORT_DECLARATION_CODE,
    sourceText,
    "unused"
  );
  const edit = deadCodePlanner.buildSafeEditForDiagnostic(diagnostic, sourceFile);
  assert.ok(edit);
  assert.equal(applyEdit(sourceText, edit), "export const value = 1;\n");
});

serial("buildSafeEditForDiagnostic removes middle named import specifier", () => {
  const sourceText = 'import { alpha, unused, omega } from "pkg";\n';
  const sourceFile = createSourceFile(sourceText);
  const diagnostic = createDiagnostic(
    deadCodeHelpers.UNUSED_DECLARATION_CODE,
    sourceText,
    "unused"
  );
  const edit = deadCodePlanner.buildSafeEditForDiagnostic(diagnostic, sourceFile);
  assert.ok(edit);
  const nextText = applyEdit(sourceText, edit);
  assert.match(nextText, /alpha/);
  assert.match(nextText, /omega/);
  assert.doesNotMatch(nextText, /\bunused\b/);
});

serial("buildSafeEditForDiagnostic removes unused default import while keeping named imports", () => {
  const sourceText = 'import unusedDefault, { keep } from "pkg";\nconsole.log(keep);\n';
  const sourceFile = createSourceFile(sourceText);
  const diagnostic = createDiagnostic(
    deadCodeHelpers.UNUSED_DECLARATION_CODE,
    sourceText,
    "unusedDefault"
  );
  const edit = deadCodePlanner.buildSafeEditForDiagnostic(diagnostic, sourceFile);
  assert.ok(edit);
  const nextText = applyEdit(sourceText, edit);
  assert.equal(nextText, 'import { keep } from "pkg";\nconsole.log(keep);\n');
});

serial("buildSafeEditForDiagnostic removes namespace import while keeping default import", () => {
  const sourceText = 'import keeper, * as unusedNs from "pkg";\nconsole.log(keeper);\n';
  const sourceFile = createSourceFile(sourceText);
  const diagnostic = createDiagnostic(
    deadCodeHelpers.UNUSED_DECLARATION_CODE,
    sourceText,
    "unusedNs"
  );
  const edit = deadCodePlanner.buildSafeEditForDiagnostic(diagnostic, sourceFile);
  assert.ok(edit);
  const nextText = applyEdit(sourceText, edit);
  assert.equal(nextText, 'import keeper from "pkg";\nconsole.log(keeper);\n');
});

serial("buildSafeEditForDiagnostic removes standalone unused local declaration", () => {
  const sourceText = [
    "export function value() {",
    "  let unusedValue: number;",
    "  return 1;",
    "}",
    ""
  ].join("\n");
  const sourceFile = createSourceFile(sourceText);
  const diagnostic = createDiagnostic(
    deadCodeHelpers.UNUSED_DECLARATION_CODE,
    sourceText,
    "unusedValue"
  );
  const edit = deadCodePlanner.buildSafeEditForDiagnostic(diagnostic, sourceFile);
  assert.ok(edit);
  const nextText = applyEdit(sourceText, edit);
  assert.doesNotMatch(nextText, /unusedValue/);
  assert.match(nextText, /return 1/);
});

serial("buildSafeEditForDiagnostic skips initialized declarations", () => {
  const sourceText = [
    "export function value() {",
    "  const unusedValue = 1;",
    "  return 1;",
    "}",
    ""
  ].join("\n");
  const sourceFile = createSourceFile(sourceText);
  const diagnostic = createDiagnostic(
    deadCodeHelpers.UNUSED_DECLARATION_CODE,
    sourceText,
    "unusedValue"
  );
  const edit = deadCodePlanner.buildSafeEditForDiagnostic(diagnostic, sourceFile);
  assert.equal(edit, null);
});

serial("runPreRefactorDeadCodePass is a no-op when prepass mode is off", async () => {
  const scopeGuard = { baselineChangedPaths: new Set() };
  const result = await prepassModule.runPreRefactorDeadCodePass(
    createPrepassOptions({ preRefactorDeadCodeMode: "off" }),
    [],
    scopeGuard
  );
  assert.equal(result.shouldContinue, true);
  assert.equal(result.scopeGuard, scopeGuard);
});

serial("runPreRefactorDeadCodePass skips prepass in dry-run mode", async () => {
  const scopeGuard = { baselineChangedPaths: new Set() };
  const result = await prepassModule.runPreRefactorDeadCodePass(
    createPrepassOptions({ dryRun: true }),
    ["/tmp/repo/src/main.ts"],
    scopeGuard
  );
  assert.equal(result.shouldContinue, true);
  assert.equal(result.scopeGuard, scopeGuard);
});

serial("runPreRefactorDeadCodePass rolls back and stops on validation failure", async () => {
  let restoredOriginal = 0;
  let restoredGit = 0;
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;

  try {
    const result = await withPatches(
      [
        [
          DEAD_CODE_MODULE_PATH,
          {
            runSafeDeadCodePrepass: async () => ({
              changedRelPaths: ["src/main.ts"],
              appliedEditCount: 1,
              skippedDiagnostics: 0,
              previewChangedRelPaths: [],
              originalContentsByPath: new Map([["src/main.ts", "before"]])
            }),
            restoreOriginalContents: async () => {
              restoredOriginal += 1;
            }
          }
        ],
        [
          SHARED_MODULE_PATH,
          {
            runShellCommandCapture: async () => ({
              exitCode: 3,
              combined: "tests failed",
              stdout: "",
              stderr: ""
            }),
            restoreUnauthorizedGitChanges: async () => {
              restoredGit += 1;
            }
          }
        ]
      ],
      async () =>
        prepassModule.runPreRefactorDeadCodePass(
          createPrepassOptions(),
          ["/tmp/repo/src/main.ts"],
          { baselineChangedPaths: new Set() }
        )
    );

    assert.equal(result.shouldContinue, false);
    assert.equal(result.scopeGuard, null);
    assert.equal(process.exitCode, 1);
    assert.equal(restoredOriginal, 1);
    assert.equal(restoredGit, 1);
  } finally {
    process.exitCode = previousExitCode;
  }
});

serial("runPreRefactorDeadCodePass rolls back and stops when auto-commit fails", async () => {
  let restoredOriginal = 0;
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;

  try {
    const result = await withPatches(
      [
        [
          DEAD_CODE_MODULE_PATH,
          {
            runSafeDeadCodePrepass: async () => ({
              changedRelPaths: ["src/main.ts"],
              appliedEditCount: 1,
              skippedDiagnostics: 0,
              previewChangedRelPaths: [],
              originalContentsByPath: new Map([["src/main.ts", "before"]])
            }),
            restoreOriginalContents: async () => {
              restoredOriginal += 1;
            }
          }
        ],
        [
          SHARED_MODULE_PATH,
          {
            runShellCommandCapture: async () => ({
              exitCode: 0,
              combined: "",
              stdout: "",
              stderr: ""
            }),
            commitGitPaths: async () => ({
              exitCode: 1,
              stdout: "commit blocked",
              stderr: "hook failed"
            })
          }
        ]
      ],
      async () =>
        prepassModule.runPreRefactorDeadCodePass(
          createPrepassOptions({ autoCommitPerFile: true }),
          ["/tmp/repo/src/main.ts"],
          null
        )
    );

    assert.equal(result.shouldContinue, false);
    assert.equal(result.scopeGuard, null);
    assert.equal(process.exitCode, 1);
    assert.equal(restoredOriginal, 1);
  } finally {
    process.exitCode = previousExitCode;
  }
});

serial("runPreRefactorDeadCodePass disables scope guard when baseline advance fails", async () => {
  const result = await withPatches(
    [
      [
        DEAD_CODE_MODULE_PATH,
        {
          runSafeDeadCodePrepass: async () => ({
            changedRelPaths: ["src/main.ts"],
            appliedEditCount: 1,
            skippedDiagnostics: 1,
            previewChangedRelPaths: [],
            originalContentsByPath: new Map([["src/main.ts", "before"]])
          })
        }
      ],
      [
        SHARED_MODULE_PATH,
        {
          runShellCommandCapture: async () => ({
            exitCode: 0,
            combined: "",
            stdout: "",
            stderr: ""
          }),
          advanceGitScopeGuardBaseline: async () => false
        }
      ]
    ],
    async () =>
      prepassModule.runPreRefactorDeadCodePass(
        createPrepassOptions(),
        ["/tmp/repo/src/main.ts"],
        { baselineChangedPaths: new Set() }
      )
  );

  assert.equal(result.shouldContinue, true);
  assert.equal(result.scopeGuard, null);
});

serial("maybeAutoCommitAttempt returns true when auto-commit is disabled", async () => {
  const result = await autoCommitModule.maybeAutoCommitAttempt(
    createAutoCommitInput({
      options: { cwd: "/tmp/repo", autoCommitPerFile: false }
    })
  );
  assert.equal(result, true);
});

serial("maybeAutoCommitAttempt restores and fails when git snapshot metadata is missing", async () => {
  let rolledBack = 0;
  const result = await withPatches(
    [
      [
        FILE_STATE_MODULE_PATH,
        {
          rollbackAttemptChanges: async () => {
            rolledBack += 1;
          }
        }
      ]
    ],
    async () =>
      autoCommitModule.maybeAutoCommitAttempt(
        createAutoCommitInput({
          scopeGuard: null,
          attemptScopeSnapshot: null
        })
      )
  );
  assert.equal(result, false);
  assert.equal(rolledBack, 1);
});

serial("maybeAutoCommitAttempt restores and fails when changed paths cannot be detected", async () => {
  let rolledBack = 0;
  const result = await withPatches(
    [
      [
        SHARED_MODULE_PATH,
        {
          detectGitChangesSinceSnapshot: async () => null
        }
      ],
      [
        FILE_STATE_MODULE_PATH,
        {
          rollbackAttemptChanges: async () => {
            rolledBack += 1;
          }
        }
      ]
    ],
    async () => autoCommitModule.maybeAutoCommitAttempt(createAutoCommitInput())
  );
  assert.equal(result, false);
  assert.equal(rolledBack, 1);
});

serial("maybeAutoCommitAttempt restores and fails on unexpected changed paths", async () => {
  let rolledBack = 0;
  const result = await withPatches(
    [
      [
        SHARED_MODULE_PATH,
        {
          detectGitChangesSinceSnapshot: async () => ["src/main.ts", "src/other.ts"]
        }
      ],
      [
        FILE_STATE_MODULE_PATH,
        {
          rollbackAttemptChanges: async () => {
            rolledBack += 1;
          }
        }
      ]
    ],
    async () =>
      autoCommitModule.maybeAutoCommitAttempt(
        createAutoCommitInput({ allowedRelPaths: ["src/main.ts"] })
      )
  );
  assert.equal(result, false);
  assert.equal(rolledBack, 1);
});

serial("maybeAutoCommitAttempt restores and fails when no stageable paths remain", async () => {
  let rolledBack = 0;
  const result = await withPatches(
    [
      [
        SHARED_MODULE_PATH,
        {
          detectGitChangesSinceSnapshot: async () => []
        }
      ],
      [
        FILE_STATE_MODULE_PATH,
        {
          rollbackAttemptChanges: async () => {
            rolledBack += 1;
          }
        }
      ]
    ],
    async () => autoCommitModule.maybeAutoCommitAttempt(createAutoCommitInput())
  );
  assert.equal(result, false);
  assert.equal(rolledBack, 1);
});

serial("maybeAutoCommitAttempt restores and fails when git commit exits non-zero", async () => {
  let rolledBack = 0;
  const result = await withPatches(
    [
      [
        SHARED_MODULE_PATH,
        {
          detectGitChangesSinceSnapshot: async () => ["src/main.ts"],
          commitGitPaths: async () => ({
            exitCode: 1,
            stdout: "commit blocked",
            stderr: "hook failed"
          })
        }
      ],
      [
        FILE_STATE_MODULE_PATH,
        {
          rollbackAttemptChanges: async () => {
            rolledBack += 1;
          }
        }
      ]
    ],
    async () => autoCommitModule.maybeAutoCommitAttempt(createAutoCommitInput())
  );
  assert.equal(result, false);
  assert.equal(rolledBack, 1);
});

serial("maybeAutoCommitAttempt succeeds when commit is created", async () => {
  let rolledBack = 0;
  const result = await withPatches(
    [
      [
        SHARED_MODULE_PATH,
        {
          detectGitChangesSinceSnapshot: async () => ["src/main.ts"],
          commitGitPaths: async () => ({
            exitCode: 0,
            stdout: "",
            stderr: ""
          })
        }
      ],
      [
        FILE_STATE_MODULE_PATH,
        {
          rollbackAttemptChanges: async () => {
            rolledBack += 1;
          }
        }
      ]
    ],
    async () => autoCommitModule.maybeAutoCommitAttempt(createAutoCommitInput())
  );
  assert.equal(result, true);
  assert.equal(rolledBack, 0);
});

serial("readCoverageSnapshot normalizes paths and clamps percentages", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-coverage-core-"));
  try {
    const summaryPath = path.join(tempDir, "coverage-summary.json");
    const summary = {
      total: { lines: { pct: 55 } },
      [path.join(tempDir, "src", "a.ts")]: { lines: { pct: 130 } },
      "src/b.ts": { lines: { pct: -5 } },
      "src/c.ts": { lines: {} },
      "src/d.ts": "invalid"
    };
    await fs.writeFile(summaryPath, JSON.stringify(summary), "utf8");
    const snapshot = await coverageCore.readCoverageSnapshot(tempDir, summaryPath);

    assert.equal(snapshot.linesPctByRelPath.get("src/a.ts"), 100);
    assert.equal(snapshot.linesPctByRelPath.get("src/b.ts"), 0);
    assert.equal(snapshot.linesPctByRelPath.has("src/c.ts"), false);
    assert.equal(snapshot.linesPctByRelPath.has("src/d.ts"), false);
    assert.equal(
      coverageCore.getCoveragePctForFile(
        snapshot,
        tempDir,
        path.join(tempDir, "src", "missing.ts")
      ),
      0
    );
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

serial("runCoverageSnapshot returns command failure result", async () => {
  const result = await withPatches(
    [
      [
        SHARED_MODULE_PATH,
        {
          runShellCommandCapture: async () => ({
            exitCode: 9,
            combined: "coverage command failed",
            stdout: "",
            stderr: ""
          })
        }
      ]
    ],
    async () => coverageCore.runCoverageSnapshot(createCoverageOptions())
  );
  assert.equal(result.exitCode, 9);
  assert.equal(result.snapshot, null);
  assert.match(result.output, /coverage command failed/);
});

serial("runCoverageSnapshot returns empty snapshot in dry-run mode", async () => {
  const result = await withPatches(
    [
      [
        SHARED_MODULE_PATH,
        {
          runShellCommandCapture: async () => ({
            exitCode: 0,
            combined: "dry-run",
            stdout: "",
            stderr: ""
          })
        }
      ]
    ],
    async () => coverageCore.runCoverageSnapshot(createCoverageOptions({ dryRun: true }))
  );
  assert.equal(result.exitCode, 0);
  assert.ok(result.snapshot);
  assert.equal(result.snapshot.linesPctByRelPath.size, 0);
});

serial("runCoverageSnapshot reports parse/load failures as exit 1", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-coverage-parse-"));
  try {
    const result = await withPatches(
      [
        [
          SHARED_MODULE_PATH,
          {
            runShellCommandCapture: async () => ({
              exitCode: 0,
              combined: "ok",
              stdout: "",
              stderr: ""
            })
          }
        ]
      ],
      async () =>
        coverageCore.runCoverageSnapshot(
          createCoverageOptions({
            cwd: tempDir,
            coverageSummaryFile: path.join(tempDir, "missing-summary.json")
          })
        )
    );

    assert.equal(result.exitCode, 1);
    assert.equal(result.snapshot, null);
    assert.match(result.output, /\[coverage\]/);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

serial("runCoverageSnapshot loads summary and supports lookup by file path", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-coverage-success-"));
  try {
    const summaryPath = path.join(tempDir, "coverage-summary.json");
    await fs.writeFile(
      summaryPath,
      JSON.stringify({
        total: { lines: { pct: 42 } },
        "src/main.ts": { lines: { pct: 87.5 } }
      }),
      "utf8"
    );

    const result = await withPatches(
      [
        [
          SHARED_MODULE_PATH,
          {
            runShellCommandCapture: async () => ({
              exitCode: 0,
              combined: "ok",
              stdout: "",
              stderr: ""
            })
          }
        ]
      ],
      async () =>
        coverageCore.runCoverageSnapshot(
          createCoverageOptions({
            cwd: tempDir,
            coverageSummaryFile: summaryPath
          })
        )
    );

    assert.equal(result.exitCode, 0);
    assert.ok(result.snapshot);
    assert.equal(
      coverageCore.getCoveragePctForFile(
        result.snapshot,
        tempDir,
        path.join(tempDir, "src", "main.ts")
      ),
      87.5
    );
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

serial("increaseCoverageTypes module exposes only TypeScript marker metadata", () => {
  delete require.cache[require.resolve(COVERAGE_TYPES_MODULE_PATH)];
  const coverageTypesModule = require(COVERAGE_TYPES_MODULE_PATH);
  assert.deepEqual(Object.keys(coverageTypesModule), []);

  const esModuleDescriptor = Object.getOwnPropertyDescriptor(
    coverageTypesModule,
    "__esModule"
  );
  assert.ok(esModuleDescriptor);
  assert.equal(esModuleDescriptor.value, true);
  assert.equal(esModuleDescriptor.enumerable, false);
});

serial("processCoverageCandidate dry-run renders prompt and returns true", async () => {
  let agentCalls = 0;
  const result = await withPatches(
    [
      [
        SHARED_MODULE_PATH,
        {
          runAgentCommand: async (input) => {
            agentCalls += 1;
            assert.equal(input.dryRun, true);
            return 0;
          }
        }
      ]
    ],
    async () =>
      coverageCandidateModule.processCoverageCandidate(
        createCoverageCandidate(),
        createCoverageOptions({ dryRun: true }),
        null
      )
  );
  assert.equal(result, true);
  assert.equal(agentCalls, 1);
});

serial("processCoverageCandidate aborts file when git snapshot capture fails", async () => {
  const result = await withPatches(
    [
      [
        SHARED_MODULE_PATH,
        {
          captureGitChangeSnapshot: async () => null
        }
      ]
    ],
    async () =>
      coverageCandidateModule.processCoverageCandidate(
        createCoverageCandidate(),
        createCoverageOptions(),
        { baselineChangedPaths: new Set() }
      )
  );
  assert.equal(result, false);
});

serial("processCoverageCandidate rejects non-test edits and rolls back", async () => {
  let rollbackCalls = 0;
  const result = await withPatches(
    [
      [
        SHARED_MODULE_PATH,
        {
          captureGitChangeSnapshot: async () => new Set(),
          runAgentCommand: async () => 0,
          detectGitChangesSinceSnapshot: async () => ["src/main.ts"]
        }
      ],
      [
        COVERAGE_HELPERS_MODULE_PATH,
        {
          rollbackAttempt: async () => {
            rollbackCalls += 1;
            return true;
          }
        }
      ]
    ],
    async () =>
      coverageCandidateModule.processCoverageCandidate(
        createCoverageCandidate(),
        createCoverageOptions(),
        { baselineChangedPaths: new Set() }
      )
  );
  assert.equal(result, false);
  assert.equal(rollbackCalls, 1);
});

serial("processCoverageCandidate rejects artifact-only edits and rolls back", async () => {
  let rollbackCalls = 0;
  const result = await withPatches(
    [
      [
        SHARED_MODULE_PATH,
        {
          captureGitChangeSnapshot: async () => new Set(),
          runAgentCommand: async () => 0,
          detectGitChangesSinceSnapshot: async () => ["coverage/coverage-summary.json"]
        }
      ],
      [
        COVERAGE_HELPERS_MODULE_PATH,
        {
          rollbackAttempt: async () => {
            rollbackCalls += 1;
            return true;
          }
        }
      ]
    ],
    async () =>
      coverageCandidateModule.processCoverageCandidate(
        createCoverageCandidate(),
        createCoverageOptions(),
        { baselineChangedPaths: new Set() }
      )
  );
  assert.equal(result, false);
  assert.equal(rollbackCalls, 1);
});

serial(
  "processCoverageCandidate injects baseline coverage feedback into first prompt",
  async () => {
    let capturedPrompt = "";
    const result = await withPatches(
      [
        [
          SHARED_MODULE_PATH,
          {
            runAgentCommand: async (input) => {
              capturedPrompt = input.prompt;
              return 1;
            }
          }
        ]
      ],
      async () =>
        coverageCandidateModule.processCoverageCandidate(
          createCoverageCandidate(),
          createCoverageOptions({
            maxAttempts: 1,
            promptTemplate: "feedback:\n{{COVERAGE_OUTPUT}}"
          }),
          null,
          { exitCode: "0", output: "BASELINE COVERAGE REPORT" }
        )
    );
    assert.equal(result, false);
    assert.match(capturedPrompt, /BASELINE COVERAGE REPORT/);
  }
);

serial(
  "processCoverageCandidate allows explicit coverage artifacts alongside test edits",
  async () => {
    const result = await withPatches(
      [
        [
          SHARED_MODULE_PATH,
          {
            captureGitChangeSnapshot: async () => new Set(),
            runAgentCommand: async () => 0,
            detectGitChangesSinceSnapshot: async () => [
              "src/main.test.ts",
              "coverage/coverage-summary.json"
            ]
          }
        ],
        [
          path.join(DIST, "increaseCoverageCoverage.js"),
          {
            runCoverageSnapshot: async () => ({
              exitCode: 0,
              output: "ok",
              snapshot: { linesPctByRelPath: new Map([["src/main.ts", 60]]) }
            }),
            getCoveragePctForFile: () => 60
          }
        ]
      ],
      async () =>
        coverageCandidateModule.processCoverageCandidate(
          createCoverageCandidate(),
          createCoverageOptions({ coverageTargetPct: 60 }),
          { baselineChangedPaths: new Set() }
        )
    );
    assert.equal(result, true);
  }
);

serial(
  "processCoverageCandidate test-file budget excludes allowed non-test artifacts",
  async () => {
    let rollbackCalls = 0;
    const result = await withPatches(
      [
        [
          SHARED_MODULE_PATH,
          {
            captureGitChangeSnapshot: async () => new Set(),
            runAgentCommand: async () => 0,
            detectGitChangesSinceSnapshot: async () => [
              "src/main.test.ts",
              "src/extra.spec.ts",
              "coverage/coverage-summary.json"
            ]
          }
        ],
        [
          COVERAGE_HELPERS_MODULE_PATH,
          {
            rollbackAttempt: async () => {
              rollbackCalls += 1;
              return true;
            }
          }
        ]
      ],
      async () =>
        coverageCandidateModule.processCoverageCandidate(
          createCoverageCandidate(),
          createCoverageOptions({ scopeMaxTestFiles: 1 }),
          { baselineChangedPaths: new Set() }
        )
    );
    assert.equal(result, false);
    assert.equal(rollbackCalls, 1);
  }
);

serial("processCoverageCandidate rolls back when coverage command fails after edit", async () => {
  let rollbackCalls = 0;
  const result = await withPatches(
    [
      [
        SHARED_MODULE_PATH,
        {
          captureGitChangeSnapshot: async () => new Set(),
          runAgentCommand: async () => 0,
          detectGitChangesSinceSnapshot: async () => ["src/main.test.ts"]
        }
      ],
      [
        COVERAGE_HELPERS_MODULE_PATH,
        {
          rollbackAttempt: async () => {
            rollbackCalls += 1;
            return true;
          }
        }
      ],
      [
        path.join(DIST, "increaseCoverageCoverage.js"),
        {
          runCoverageSnapshot: async () => ({
            exitCode: 2,
            output: "coverage failed",
            snapshot: null
          })
        }
      ]
    ],
    async () =>
      coverageCandidateModule.processCoverageCandidate(
        createCoverageCandidate(),
        createCoverageOptions(),
        { baselineChangedPaths: new Set() }
      )
  );
  assert.equal(result, false);
  assert.equal(rollbackCalls, 1);
});

serial("processCoverageCandidate rolls back when coverage increase is below minimum delta", async () => {
  let rollbackCalls = 0;
  const result = await withPatches(
    [
      [
        SHARED_MODULE_PATH,
        {
          captureGitChangeSnapshot: async () => new Set(),
          runAgentCommand: async () => 0,
          detectGitChangesSinceSnapshot: async () => ["src/main.test.ts"]
        }
      ],
      [
        COVERAGE_HELPERS_MODULE_PATH,
        {
          rollbackAttempt: async () => {
            rollbackCalls += 1;
            return true;
          }
        }
      ],
      [
        path.join(DIST, "increaseCoverageCoverage.js"),
        {
          runCoverageSnapshot: async () => ({
            exitCode: 0,
            output: "ok",
            snapshot: { linesPctByRelPath: new Map([["src/main.ts", 40.1]]) }
          }),
          getCoveragePctForFile: () => 40.1
        }
      ]
    ],
    async () =>
      coverageCandidateModule.processCoverageCandidate(
        createCoverageCandidate(),
        createCoverageOptions({ minCoverageDelta: 0.5 }),
        { baselineChangedPaths: new Set() }
      )
  );
  assert.equal(result, false);
  assert.equal(rollbackCalls, 1);
});

serial("processCoverageCandidate succeeds after incremental coverage increases", async () => {
  let coverageIndex = 0;
  const coverageValues = [50, 60];
  const result = await withPatches(
    [
      [
        SHARED_MODULE_PATH,
        {
          captureGitChangeSnapshot: async () => new Set(),
          runAgentCommand: async () => 0,
          detectGitChangesSinceSnapshot: async () => ["src/main.test.ts"]
        }
      ],
      [
        path.join(DIST, "increaseCoverageCoverage.js"),
        {
          runCoverageSnapshot: async () => ({
            exitCode: 0,
            output: "ok",
            snapshot: { linesPctByRelPath: new Map([["src/main.ts", 60]]) }
          }),
          getCoveragePctForFile: () => {
            const value = coverageValues[coverageIndex] ?? 60;
            coverageIndex += 1;
            return value;
          }
        }
      ]
    ],
    async () =>
      coverageCandidateModule.processCoverageCandidate(
        createCoverageCandidate(),
        createCoverageOptions({ maxAttempts: 2, coverageTargetPct: 60 }),
        { baselineChangedPaths: new Set() }
      )
  );
  assert.equal(result, true);
});

serial("processCoverageCandidate returns true when file already meets target coverage", async () => {
  const result = await coverageCandidateModule.processCoverageCandidate(
    createCoverageCandidate({ baselineCoveragePct: 75 }),
    createCoverageOptions({ coverageTargetPct: 60 }),
    null
  );
  assert.equal(result, true);
});

serial(
  "applyIntentHeader dry-run resolves prompt from repo cwd and uses echo fallback",
  async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-apply-intent-inproc-dry-"));
    const restoreEnv = applyEnv({
      AI_FILE_PATH: "src/main.ts",
      INTENT_PROMPT_FILE: " prompts/custom-intent.md ",
      PROCESS_DRY_RUN: "1",
      AI_AGENT_CMD: "",
      TEST_CMD: "make test"
    });
    const previousCwd = process.cwd();
    const originalExit = process.exit;
    const originalStdoutWrite = process.stdout.write;
    const originalStderrWrite = process.stderr.write;
    const originalChdir = process.chdir;
    const stdoutChunks = [];
    const stderrChunks = [];
    const exitCodes = [];
    const chdirCalls = [];
    const captured = {};

    try {
      process.stdout.write = ((chunk) => {
        stdoutChunks.push(String(chunk));
        return true;
      });
      process.stderr.write = ((chunk) => {
        stderrChunks.push(String(chunk));
        return true;
      });
      process.exit = ((code) => {
        exitCodes.push(code);
      });
      process.chdir = ((nextCwd) => {
        chdirCalls.push(nextCwd);
        return originalChdir.call(process, nextCwd);
      });

      await withPatches(
        [
          [
            TEMPLATE_MODULE_PATH,
            {
              buildTemplateVars: (filePath, cwd) => {
                const ext = path.extname(filePath);
                const relpath = path.relative(cwd, filePath).split(path.sep).join("/");
                return {
                  path: filePath,
                  relpath,
                  dir: path.dirname(filePath),
                  name: path.basename(filePath),
                  stem: path.basename(filePath, ext),
                  ext
                };
              }
            }
          ],
          [
            SHARED_MODULE_PATH,
            {
              resolveRepoCwd: async () => tempDir,
              getToolRoot: () => "/tool-root",
              loadPromptTemplateFromFile: async (promptFile, cwd) => {
                captured.promptFile = promptFile;
                captured.cwd = cwd;
                return "PROMPT={{FILE_RELPATH}}";
              },
              parseBoolean: () => true,
              renderPromptTemplate: (_template, vars) => {
                captured.vars = vars;
                return `prompt-for:${vars.FILE_RELPATH}`;
              },
              runAgentCommand: async (input) => {
                captured.agentInput = input;
                return 0;
              }
            }
          ]
        ],
        async () => {
          await loadFreshModule(APPLY_INTENT_HEADER_MODULE_PATH);
          for (let attempt = 0; attempt < 20; attempt += 1) {
            if (captured.agentInput || exitCodes.length > 0 || stderrChunks.length > 0) {
              break;
            }
            await new Promise((resolve) => setImmediate(resolve));
          }
        }
      );

      const promptCwd = captured.cwd ?? captured.agentInput?.cwd;
      assert.ok(promptCwd);
      const realRepoCwd = await fs.realpath(promptCwd);
      assert.equal(chdirCalls.length, 1);
      assert.equal(await fs.realpath(chdirCalls[0]), realRepoCwd);
      assert.equal(exitCodes.length, 0);
      assert.equal(stderrChunks.join(""), "");
      assert.match(stdoutChunks.join(""), /\[intent\] src\/main\.ts/);
      assert.ok(captured.promptFile);
      assert.equal(
        path.relative(realRepoCwd, captured.promptFile).split(path.sep).join("/"),
        "prompts/custom-intent.md"
      );
      assert.equal(captured.vars.FILE_RELPATH, "src/main.ts");
      assert.equal(captured.vars.TEST_CMD, "make test");
      assert.equal(captured.vars.ATTEMPT, "1");
      assert.equal(captured.vars.MAX_ATTEMPTS, "1");
      assert.equal(captured.agentInput.commandTemplate, "echo {prompt}");
      assert.equal(await fs.realpath(captured.agentInput.cwd), realRepoCwd);
      assert.equal(captured.agentInput.dryRun, true);
      assert.equal(captured.agentInput.prompt, "prompt-for:src/main.ts");
      assert.equal(
        path.relative(captured.agentInput.cwd, captured.agentInput.filePath)
          .split(path.sep)
          .join("/"),
        "src/main.ts"
      );
    } finally {
      delete require.cache[require.resolve(APPLY_INTENT_HEADER_MODULE_PATH)];
      process.stdout.write = originalStdoutWrite;
      process.stderr.write = originalStderrWrite;
      process.exit = originalExit;
      process.chdir = originalChdir;
      originalChdir.call(process, previousCwd);
      restoreEnv();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }
);

serial("applyIntentHeader uses default prompt file and exits with agent status", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-apply-intent-inproc-exit-"));
  const restoreEnv = applyEnv({
    AI_FILE_PATH: path.join(tempDir, "src/main.ts"),
    INTENT_PROMPT_FILE: undefined,
    PROCESS_DRY_RUN: "0",
    AI_AGENT_CMD: "codex exec {prompt}",
    TEST_CMD: ""
  });
  const previousCwd = process.cwd();
  const originalExit = process.exit;
  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;
  const originalChdir = process.chdir;
  const stdoutChunks = [];
  const stderrChunks = [];
  const exitCodes = [];
  const chdirCalls = [];
  const captured = {};

  try {
    process.stdout.write = ((chunk) => {
      stdoutChunks.push(String(chunk));
      return true;
    });
    process.stderr.write = ((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    process.exit = ((code) => {
      exitCodes.push(code);
    });
    process.chdir = ((nextCwd) => {
      chdirCalls.push(nextCwd);
      return originalChdir.call(process, nextCwd);
    });

    await withPatches(
      [
        [
          TEMPLATE_MODULE_PATH,
          {
            buildTemplateVars: (filePath, cwd) => {
              const ext = path.extname(filePath);
              const relpath = path.relative(cwd, filePath).split(path.sep).join("/");
              return {
                path: filePath,
                relpath,
                dir: path.dirname(filePath),
                name: path.basename(filePath),
                stem: path.basename(filePath, ext),
                ext
              };
            }
          }
        ],
        [
          SHARED_MODULE_PATH,
          {
            resolveRepoCwd: async (_env, initialCwd) => initialCwd,
            getToolRoot: () => "/tool-root",
            loadPromptTemplateFromFile: async (promptFile) => {
              captured.promptFile = promptFile;
              return "PROMPT={{FILE_RELPATH}}";
            },
            parseBoolean: () => false,
            renderPromptTemplate: (_template, vars) => `prompt-for:${vars.FILE_RELPATH}`,
            runAgentCommand: async (input) => {
              captured.agentInput = input;
              return 7;
            }
          }
        ]
      ],
      async () => {
        await loadFreshModule(APPLY_INTENT_HEADER_MODULE_PATH);
      }
    );

    assert.deepEqual(chdirCalls, []);
    assert.equal(stderrChunks.join(""), "");
    assert.match(stdoutChunks.join(""), /\[intent\] .+main\.ts/);
    assert.deepEqual(exitCodes, [7]);
    assert.equal(captured.promptFile, path.join("/tool-root", "prompts/intent-header.md"));
    assert.equal(captured.agentInput.commandTemplate, "codex exec {prompt}");
    assert.equal(captured.agentInput.dryRun, false);
  } finally {
    delete require.cache[require.resolve(APPLY_INTENT_HEADER_MODULE_PATH)];
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    process.exit = originalExit;
    process.chdir = originalChdir;
    originalChdir.call(process, previousCwd);
    restoreEnv();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

serial("applyIntentHeader reports fatal error when AI_FILE_PATH is missing", async () => {
  const restoreEnv = applyEnv({
    AI_FILE_PATH: "",
    PROCESS_DRY_RUN: "1",
    AI_AGENT_CMD: ""
  });
  const originalExit = process.exit;
  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;
  const stdoutChunks = [];
  const stderrChunks = [];
  const exitCodes = [];
  let runAgentCalls = 0;

  try {
    process.stdout.write = ((chunk) => {
      stdoutChunks.push(String(chunk));
      return true;
    });
    process.stderr.write = ((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    process.exit = ((code) => {
      exitCodes.push(code);
    });

    await withPatches(
      [
        [
          SHARED_MODULE_PATH,
          {
            resolveRepoCwd: async (_env, initialCwd) => initialCwd,
            runAgentCommand: async () => {
              runAgentCalls += 1;
              return 0;
            }
          }
        ]
      ],
      async () => {
        await loadFreshModule(APPLY_INTENT_HEADER_MODULE_PATH);
      }
    );

    assert.deepEqual(exitCodes, [1]);
    assert.equal(runAgentCalls, 0);
    assert.doesNotMatch(stdoutChunks.join(""), /\[intent\]/);
    assert.match(
      stderrChunks.join(""),
      /\[fatal\] AI_FILE_PATH is required \(this script is run per file\)\./
    );
  } finally {
    delete require.cache[require.resolve(APPLY_INTENT_HEADER_MODULE_PATH)];
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    process.exit = originalExit;
    restoreEnv();
  }
});

serial("applyIntentHeader reports fatal error when AI_AGENT_CMD is missing in non-dry run", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-apply-intent-inproc-cmd-"));
  const restoreEnv = applyEnv({
    AI_FILE_PATH: path.join(tempDir, "src/main.ts"),
    PROCESS_DRY_RUN: "0",
    AI_AGENT_CMD: ""
  });
  const originalExit = process.exit;
  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;
  const stdoutChunks = [];
  const stderrChunks = [];
  const exitCodes = [];
  let runAgentCalls = 0;

  try {
    process.stdout.write = ((chunk) => {
      stdoutChunks.push(String(chunk));
      return true;
    });
    process.stderr.write = ((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    process.exit = ((code) => {
      exitCodes.push(code);
    });

    await withPatches(
      [
        [
          TEMPLATE_MODULE_PATH,
          {
            buildTemplateVars: (filePath, cwd) => {
              const ext = path.extname(filePath);
              const relpath = path.relative(cwd, filePath).split(path.sep).join("/");
              return {
                path: filePath,
                relpath,
                dir: path.dirname(filePath),
                name: path.basename(filePath),
                stem: path.basename(filePath, ext),
                ext
              };
            }
          }
        ],
        [
          SHARED_MODULE_PATH,
          {
            resolveRepoCwd: async (_env, initialCwd) => initialCwd,
            getToolRoot: () => "/tool-root",
            loadPromptTemplateFromFile: async () => "PROMPT={{FILE_RELPATH}}",
            parseBoolean: () => false,
            renderPromptTemplate: () => "prompt",
            runAgentCommand: async () => {
              runAgentCalls += 1;
              return 0;
            }
          }
        ]
      ],
      async () => {
        await loadFreshModule(APPLY_INTENT_HEADER_MODULE_PATH);
      }
    );

    assert.deepEqual(exitCodes, [1]);
    assert.equal(runAgentCalls, 0);
    assert.doesNotMatch(stdoutChunks.join(""), /\[intent\]/);
    assert.match(stderrChunks.join(""), /\[fatal\] AI_AGENT_CMD is required\./);
  } finally {
    delete require.cache[require.resolve(APPLY_INTENT_HEADER_MODULE_PATH)];
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    process.exit = originalExit;
    restoreEnv();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
