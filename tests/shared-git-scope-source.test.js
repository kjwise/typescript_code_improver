const assert = require("node:assert/strict");
const fsSync = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

const TOOL_ROOT = path.resolve(__dirname, "..");
const SHARED_GIT_SCOPE_SOURCE_MODULE_PATH = path.join(
  TOOL_ROOT,
  "src",
  "processes",
  "sharedGitScope.ts"
);
const SHARED_PATH_FILTERS_SOURCE_MODULE_PATH = path.join(
  TOOL_ROOT,
  "src",
  "processes",
  "sharedPathFilters.ts"
);
const SHARED_PROCESS_EXECUTION_SOURCE_MODULE_PATH = path.join(
  TOOL_ROOT,
  "src",
  "processes",
  "sharedProcessExecution.ts"
);

function serial(name, fn) {
  return test(name, { concurrency: false }, fn);
}

function clearModuleCacheEntry(modulePath) {
  try {
    delete require.cache[require.resolve(modulePath)];
  } catch {}
}

function clearSharedGitScopeSourceCache() {
  clearModuleCacheEntry(SHARED_GIT_SCOPE_SOURCE_MODULE_PATH);
  clearModuleCacheEntry(SHARED_PATH_FILTERS_SOURCE_MODULE_PATH);
  clearModuleCacheEntry(SHARED_PROCESS_EXECUTION_SOURCE_MODULE_PATH);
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

async function withTypeScriptRequire(fn) {
  const previousLoader = require.extensions[".ts"];
  require.extensions[".ts"] = (module, filename) => {
    const sourceText = fsSync.readFileSync(filename, "utf8");
    const { outputText } = ts.transpileModule(sourceText, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true
      },
      fileName: filename
    });
    module._compile(outputText, filename);
  };

  try {
    return await fn();
  } finally {
    if (previousLoader) {
      require.extensions[".ts"] = previousLoader;
    } else {
      delete require.extensions[".ts"];
    }
  }
}

async function withSharedGitScopeSource(patch, fn) {
  return withTypeScriptRequire(async () => {
    clearSharedGitScopeSourceCache();

    const restores = [];
    try {
      if (patch?.runCommandCapture) {
        restores.push(
          patchModule(SHARED_PROCESS_EXECUTION_SOURCE_MODULE_PATH, {
            runCommandCapture: patch.runCommandCapture
          })
        );
      }
      if (patch?.normalizeRelPath || patch?.isLikelyTestRelPath) {
        const pathFilterPatch = {};
        if (patch.normalizeRelPath) {
          pathFilterPatch.normalizeRelPath = patch.normalizeRelPath;
        }
        if (patch.isLikelyTestRelPath) {
          pathFilterPatch.isLikelyTestRelPath = patch.isLikelyTestRelPath;
        }
        restores.push(
          patchModule(SHARED_PATH_FILTERS_SOURCE_MODULE_PATH, pathFilterPatch)
        );
      }

      const sharedGitScope = require(SHARED_GIT_SCOPE_SOURCE_MODULE_PATH);
      return await fn(sharedGitScope);
    } finally {
      for (let index = restores.length - 1; index >= 0; index -= 1) {
        restores[index]();
      }
      clearSharedGitScopeSourceCache();
    }
  });
}

function gitResult(exitCode, stdout = "", stderr = "") {
  return { exitCode, stdout, stderr };
}

function createRunCommandCaptureStub(expectedCalls) {
  const pending = expectedCalls.map((call) => ({ ...call }));
  const calls = [];

  const stub = async (command, options) => {
    calls.push({ command, options });
    const next = pending.shift();
    assert.ok(
      next,
      `unexpected runCommandCapture call: ${command} ${(options?.args || []).join(" ")}`
    );
    assert.equal(command, "git");

    if (Object.prototype.hasOwnProperty.call(next, "cwd")) {
      assert.equal(options.cwd, next.cwd);
    }
    if (Object.prototype.hasOwnProperty.call(next, "args")) {
      assert.deepEqual(options.args, next.args);
    }
    if (typeof next.assert === "function") {
      next.assert(command, options);
    }

    return typeof next.result === "function"
      ? next.result({ command, options })
      : next.result;
  };

  stub.assertComplete = () => {
    assert.equal(pending.length, 0, "expected all mocked git commands to be used");
  };
  stub.calls = calls;

  return stub;
}

serial(
  "shared git scope source createGitScopeGuard handles failure modes and parses baseline",
  async () => {
    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo/subdir",
          args: ["rev-parse", "--show-toplevel"],
          result: gitResult(1, "", "fatal")
        }
      ]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        assert.equal(await sharedGitScope.createGitScopeGuard("/repo/subdir"), null);
      });
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo/subdir",
          args: ["rev-parse", "--show-toplevel"],
          result: gitResult(0, "   \n")
        }
      ]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        assert.equal(await sharedGitScope.createGitScopeGuard("/repo/subdir"), null);
      });
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo/subdir",
          args: ["rev-parse", "--show-toplevel"],
          result: gitResult(0, "/repo\n")
        },
        {
          cwd: "/repo",
          args: ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
          result: gitResult(1, "", "status failed")
        }
      ]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        assert.equal(await sharedGitScope.createGitScopeGuard("/repo/subdir"), null);
      });
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo/subdir",
          args: ["rev-parse", "--show-toplevel"],
          result: gitResult(0, "/repo\n")
        },
        {
          cwd: "/repo",
          args: ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
          result: gitResult(
            0,
            [
              " M src/changed.ts",
              "R  src/old.ts -> src/new.ts",
              "?? tests/new.test.ts",
              ""
            ].join("\n")
          )
        }
      ]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        const guard = await sharedGitScope.createGitScopeGuard("/repo/subdir");
        assert.deepEqual(guard, {
          cwd: "/repo",
          baselineChangedPaths: new Set([
            "src/changed.ts",
            "src/old.ts",
            "src/new.ts",
            "tests/new.test.ts"
          ])
        });
      });
      runCommandCapture.assertComplete();
    }
  }
);

serial(
  "shared git scope source detectUnauthorizedGitChanges filters baseline and allowed paths",
  async () => {
    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo",
          args: ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
          result: gitResult(1, "", "status failed")
        }
      ]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        const result = await sharedGitScope.detectUnauthorizedGitChanges(
          { cwd: "/repo", baselineChangedPaths: new Set(["baseline.ts"]) },
          ["allowed.ts"]
        );
        assert.equal(result, null);
      });
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo",
          args: ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
          result: gitResult(
            0,
            [" M zeta.ts", " M allowed.ts", " M baseline.ts", " M alpha.ts"].join("\n")
          )
        }
      ]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        const result = await sharedGitScope.detectUnauthorizedGitChanges(
          { cwd: "/repo", baselineChangedPaths: new Set(["baseline.ts"]) },
          ["allowed.ts"]
        );
        assert.deepEqual(result, ["alpha.ts", "zeta.ts"]);
      });
      runCommandCapture.assertComplete();
    }
  }
);

serial(
  "shared git scope source captures snapshots and detects sorted diffs from snapshot",
  async () => {
    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo",
          args: ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
          result: gitResult(1, "", "status failed")
        }
      ]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        assert.equal(
          await sharedGitScope.captureGitChangeSnapshot({
            cwd: "/repo",
            baselineChangedPaths: new Set()
          }),
          null
        );
      });
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo",
          args: ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
          result: gitResult(0, [" M src/current.ts", "?? tests/current.test.ts"].join("\n"))
        }
      ]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        const snapshot = await sharedGitScope.captureGitChangeSnapshot({
          cwd: "/repo",
          baselineChangedPaths: new Set()
        });
        assert.deepEqual(snapshot, new Set(["src/current.ts", "tests/current.test.ts"]));
      });
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo",
          args: ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
          result: gitResult(1, "", "status failed")
        }
      ]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        assert.equal(
          await sharedGitScope.detectGitChangesSinceSnapshot(
            { cwd: "/repo", baselineChangedPaths: new Set() },
            new Set(["src/current.ts"])
          ),
          null
        );
      });
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo",
          args: ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
          result: gitResult(0, [" M src/zeta.ts", " M src/alpha.ts", " M src/base.ts"].join("\n"))
        }
      ]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        const result = await sharedGitScope.detectGitChangesSinceSnapshot(
          { cwd: "/repo", baselineChangedPaths: new Set() },
          new Set(["src/base.ts"])
        );
        assert.deepEqual(result, ["src/alpha.ts", "src/zeta.ts"]);
      });
      runCommandCapture.assertComplete();
    }
  }
);

serial(
  "shared git scope source buildScopeAllowlistForAttempt enforces scope and candidate filters",
  async () => {
    {
      const runCommandCapture = createRunCommandCaptureStub([]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        const allowlist = await sharedGitScope.buildScopeAllowlistForAttempt(
          { cwd: "/repo", baselineChangedPaths: new Set() },
          {
            cwd: "/repo/src",
            targetFilePath: "/repo/src",
            extensions: [".ts"],
            allowAdditionalFiles: false,
            maxAdditionalFiles: 5
          }
        );
        assert.deepEqual(allowlist, ["src"]);
      });
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        const allowlist = await sharedGitScope.buildScopeAllowlistForAttempt(
          { cwd: "/repo", baselineChangedPaths: new Set() },
          {
            cwd: "/repo",
            targetFilePath: "/repo/src/target.ts",
            extensions: [".ts"],
            allowAdditionalFiles: true,
            maxAdditionalFiles: 0
          }
        );
        assert.deepEqual(allowlist, ["src/target.ts"]);
      });
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo",
          args: ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
          result: gitResult(1, "", "status failed")
        }
      ]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        const allowlist = await sharedGitScope.buildScopeAllowlistForAttempt(
          { cwd: "/repo", baselineChangedPaths: new Set() },
          {
            cwd: "/repo",
            targetFilePath: "/repo/src/target.ts",
            extensions: [".ts"],
            allowAdditionalFiles: true,
            maxAdditionalFiles: 2
          }
        );
        assert.equal(allowlist, null);
      });
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo",
          args: ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
          result: gitResult(
            0,
            [
              " M src/target.ts",
              " M src/helper.ts",
              " M src/component.spec.ts",
              " M src/ignore.js",
              " M src/alpha.ts",
              " M src/zeta.ts",
              " M src/baseline.ts",
              " M other/outside.ts"
            ].join("\n")
          )
        }
      ]);

      await withSharedGitScopeSource(
        {
          runCommandCapture,
          isLikelyTestRelPath: (relPath) => relPath.includes(".spec.")
        },
        async (sharedGitScope) => {
          const allowlist = await sharedGitScope.buildScopeAllowlistForAttempt(
            { cwd: "/repo", baselineChangedPaths: new Set(["src/baseline.ts"]) },
            {
              cwd: "/repo",
              targetFilePath: "/repo/src/target.ts",
              extensions: [".TS"],
              allowAdditionalFiles: true,
              maxAdditionalFiles: 2
            }
          );
          assert.deepEqual(allowlist, ["src/target.ts", "src/alpha.ts", "src/helper.ts"]);
        }
      );
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo",
          args: ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
          result: gitResult(0, [" M src/target.ts", " M src/extra.js"].join("\n"))
        }
      ]);

      await withSharedGitScopeSource(
        {
          runCommandCapture,
          isLikelyTestRelPath: () => false
        },
        async (sharedGitScope) => {
          const allowlist = await sharedGitScope.buildScopeAllowlistForAttempt(
            { cwd: "/repo", baselineChangedPaths: new Set() },
            {
              cwd: "/repo",
              targetFilePath: "/repo/src/target.ts",
              extensions: [],
              allowAdditionalFiles: true,
              maxAdditionalFiles: 1
            }
          );
          assert.deepEqual(allowlist, ["src/target.ts", "src/extra.js"]);
        }
      );
      runCommandCapture.assertComplete();
    }
  }
);

serial(
  "shared git scope source restore helpers no-op on empty scope and restore scoped paths",
  async () => {
    {
      const runCommandCapture = createRunCommandCaptureStub([]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        await sharedGitScope.restoreUnauthorizedGitChanges(
          { cwd: "/repo", baselineChangedPaths: new Set() },
          []
        );
      });
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo",
          args: ["restore", "--worktree", "--staged", "--", "src/unauthorized.ts", "tmp/new.ts"],
          result: gitResult(0, "")
        },
        {
          cwd: "/repo",
          args: ["clean", "-f", "--", "src/unauthorized.ts", "tmp/new.ts"],
          result: gitResult(0, "")
        }
      ]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        await sharedGitScope.restoreUnauthorizedGitChanges(
          { cwd: "/repo", baselineChangedPaths: new Set() },
          ["src/unauthorized.ts", "tmp/new.ts"]
        );
      });
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo",
          args: ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
          result: gitResult(1, "", "status failed")
        }
      ]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        assert.equal(
          await sharedGitScope.restoreGitChangesSinceSnapshot(
            { cwd: "/repo", baselineChangedPaths: new Set() },
            new Set(["src/base.ts"])
          ),
          null
        );
      });
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo",
          args: ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
          result: gitResult(0, " M src/base.ts")
        }
      ]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        const restored = await sharedGitScope.restoreGitChangesSinceSnapshot(
          { cwd: "/repo", baselineChangedPaths: new Set() },
          new Set(["src/base.ts"])
        );
        assert.deepEqual(restored, []);
      });
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo",
          args: ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
          result: gitResult(0, [" M src/base.ts", " M src/new.ts"].join("\n"))
        },
        {
          cwd: "/repo",
          args: ["restore", "--worktree", "--staged", "--", "src/new.ts"],
          result: gitResult(0, "")
        },
        {
          cwd: "/repo",
          args: ["clean", "-f", "--", "src/new.ts"],
          result: gitResult(0, "")
        }
      ]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        const restored = await sharedGitScope.restoreGitChangesSinceSnapshot(
          { cwd: "/repo", baselineChangedPaths: new Set() },
          new Set(["src/base.ts"])
        );
        assert.deepEqual(restored, ["src/new.ts"]);
      });
      runCommandCapture.assertComplete();
    }
  }
);

serial(
  "shared git scope source advanceGitScopeGuardBaseline updates baseline only on successful status",
  async () => {
    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo",
          args: ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
          result: gitResult(1, "", "status failed")
        }
      ]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        const guard = { cwd: "/repo", baselineChangedPaths: new Set(["src/original.ts"]) };
        assert.equal(await sharedGitScope.advanceGitScopeGuardBaseline(guard), false);
        assert.deepEqual(guard.baselineChangedPaths, new Set(["src/original.ts"]));
      });
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo",
          args: ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
          result: gitResult(0, [" M src/updated.ts", "?? tests/updated.test.ts"].join("\n"))
        }
      ]);

      await withSharedGitScopeSource({ runCommandCapture }, async (sharedGitScope) => {
        const guard = { cwd: "/repo", baselineChangedPaths: new Set(["src/original.ts"]) };
        assert.equal(await sharedGitScope.advanceGitScopeGuardBaseline(guard), true);
        assert.deepEqual(
          guard.baselineChangedPaths,
          new Set(["src/updated.ts", "tests/updated.test.ts"])
        );
      });
      runCommandCapture.assertComplete();
    }
  }
);

serial(
  "shared git scope source commitGitPaths normalizes paths and handles add/commit outcomes",
  async () => {
    const normalizeRelPath = (value) => {
      const trimmed = value.trim();
      if (trimmed === "drop") {
        return "";
      }
      return trimmed.replaceAll("\\", "/").toLowerCase();
    };

    {
      const runCommandCapture = createRunCommandCaptureStub([]);

      await withSharedGitScopeSource(
        { runCommandCapture, normalizeRelPath },
        async (sharedGitScope) => {
          const result = await sharedGitScope.commitGitPaths(
            "/repo",
            ["", "drop", "  "],
            "message"
          );
          assert.deepEqual(result, gitResult(0, "", ""));
        }
      );
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo",
          args: ["add", "--", "src/a.ts", "src/b.ts", "src/c.ts"],
          result: gitResult(1, "", "add failed")
        }
      ]);

      await withSharedGitScopeSource(
        { runCommandCapture, normalizeRelPath },
        async (sharedGitScope) => {
          const result = await sharedGitScope.commitGitPaths(
            "/repo",
            [" SRC/B.TS ", "src/a.ts", "drop", "src/a.ts", "src\\c.ts"],
            "commit message"
          );
          assert.deepEqual(result, gitResult(1, "", "add failed"));
        }
      );
      runCommandCapture.assertComplete();
    }

    {
      const runCommandCapture = createRunCommandCaptureStub([
        {
          cwd: "/repo",
          args: ["add", "--", "src/a.ts", "src/b.ts"],
          result: gitResult(0, "")
        },
        {
          cwd: "/repo",
          args: ["commit", "-m", "ship it", "--", "src/a.ts", "src/b.ts"],
          result: gitResult(0, "committed", "")
        }
      ]);

      await withSharedGitScopeSource(
        { runCommandCapture, normalizeRelPath },
        async (sharedGitScope) => {
          const result = await sharedGitScope.commitGitPaths(
            "/repo",
            ["SRC/B.TS", "src/a.ts", "src/a.ts"],
            "ship it"
          );
          assert.deepEqual(result, gitResult(0, "committed", ""));
        }
      );
      runCommandCapture.assertComplete();
    }
  }
);
