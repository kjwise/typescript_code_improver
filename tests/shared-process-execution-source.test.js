const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fsSync = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

const TOOL_ROOT = path.resolve(__dirname, "..");
const SHARED_PROCESS_EXECUTION_SOURCE_MODULE_PATH = path.join(
  TOOL_ROOT,
  "src",
  "processes",
  "sharedProcessExecution.ts"
);
const TEMPLATE_SOURCE_MODULE_PATH = path.join(TOOL_ROOT, "src", "template.ts");
const CHILD_PROCESS_MODULE_PATH = "node:child_process";

function serial(name, fn) {
  return test(name, { concurrency: false }, fn);
}

function clearModuleCacheEntry(modulePath) {
  try {
    delete require.cache[require.resolve(modulePath)];
  } catch {}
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

async function withSharedProcessExecutionSource(patch, fn) {
  return withTypeScriptRequire(async () => {
    clearModuleCacheEntry(SHARED_PROCESS_EXECUTION_SOURCE_MODULE_PATH);
    clearModuleCacheEntry(TEMPLATE_SOURCE_MODULE_PATH);

    const restores = [];
    try {
      if (patch?.spawn) {
        restores.push(
          patchModule(CHILD_PROCESS_MODULE_PATH, {
            spawn: patch.spawn
          })
        );
      }
      if (patch?.template) {
        restores.push(patchModule(TEMPLATE_SOURCE_MODULE_PATH, patch.template));
      }

      const sharedProcessExecution = require(SHARED_PROCESS_EXECUTION_SOURCE_MODULE_PATH);
      return await fn(sharedProcessExecution);
    } finally {
      for (let index = restores.length - 1; index >= 0; index -= 1) {
        restores[index]();
      }
      clearModuleCacheEntry(SHARED_PROCESS_EXECUTION_SOURCE_MODULE_PATH);
      clearModuleCacheEntry(TEMPLATE_SOURCE_MODULE_PATH);
    }
  });
}

function createSpawnStub() {
  const calls = [];
  const spawn = (...args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    calls.push({ args, child });
    return child;
  };
  spawn.calls = calls;
  return spawn;
}

function captureProcessWrites() {
  const stdoutWrites = [];
  const stderrWrites = [];
  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;

  process.stdout.write = (chunk, encoding, callback) => {
    stdoutWrites.push(String(chunk));
    if (typeof encoding === "function") {
      encoding();
    }
    if (typeof callback === "function") {
      callback();
    }
    return true;
  };
  process.stderr.write = (chunk, encoding, callback) => {
    stderrWrites.push(String(chunk));
    if (typeof encoding === "function") {
      encoding();
    }
    if (typeof callback === "function") {
      callback();
    }
    return true;
  };

  return {
    stdoutWrites,
    stderrWrites,
    restore() {
      process.stdout.write = originalStdoutWrite;
      process.stderr.write = originalStderrWrite;
    }
  };
}

serial(
  "shared process execution source runCommandCapture supports args mode, inherited output, and close fallback",
  async () => {
    const spawn = createSpawnStub();

    await withSharedProcessExecutionSource({ spawn }, async (sharedProcessExecution) => {
      const writes = captureProcessWrites();
      try {
        const pending = sharedProcessExecution.runCommandCapture("echo", {
          cwd: "/repo",
          args: ["alpha", "beta"],
          env: { FLAG: "1" },
          shell: true,
          inheritOutput: true,
          limit: 4
        });

        assert.equal(spawn.calls.length, 1);
        const firstCall = spawn.calls[0];
        assert.deepEqual(firstCall.args, [
          "echo",
          ["alpha", "beta"],
          {
            cwd: "/repo",
            env: { FLAG: "1" },
            shell: true,
            stdio: ["inherit", "pipe", "pipe"]
          }
        ]);

        firstCall.child.stdout.emit("data", Buffer.from("123", "utf8"));
        firstCall.child.stdout.emit("data", Buffer.from("45", "utf8"));
        firstCall.child.stderr.emit("data", Buffer.from("abcde", "utf8"));
        firstCall.child.emit("close", null);

        const result = await pending;
        assert.deepEqual(result, { exitCode: 1, stdout: "2345", stderr: "bcde" });
        assert.deepEqual(writes.stdoutWrites, ["123", "45"]);
        assert.deepEqual(writes.stderrWrites, ["abcde"]);
      } finally {
        writes.restore();
      }
    });
  }
);

serial(
  "shared process execution source runCommandCapture resolves on error with options mode spawn",
  async () => {
    const spawn = createSpawnStub();

    await withSharedProcessExecutionSource({ spawn }, async (sharedProcessExecution) => {
      const writes = captureProcessWrites();
      try {
        const pending = sharedProcessExecution.runCommandCapture("git", {
          cwd: "/repo",
          env: { FLAG: "2" },
          shell: false,
          inheritOutput: false
        });

        assert.equal(spawn.calls.length, 1);
        const firstCall = spawn.calls[0];
        assert.deepEqual(firstCall.args, [
          "git",
          {
            cwd: "/repo",
            env: { FLAG: "2" },
            shell: false,
            stdio: ["ignore", "pipe", "pipe"]
          }
        ]);

        firstCall.child.stdout.emit("data", Buffer.from("out", "utf8"));
        firstCall.child.stderr.emit("data", Buffer.from("err", "utf8"));
        firstCall.child.emit("error", new Error("spawn failed"));

        const result = await pending;
        assert.deepEqual(result, { exitCode: 1, stdout: "out", stderr: "err" });
        assert.deepEqual(writes.stdoutWrites, []);
        assert.deepEqual(writes.stderrWrites, []);
      } finally {
        writes.restore();
      }
    });
  }
);

serial(
  "shared process execution source runShellCommand handles dry-run, close, and error exits",
  async () => {
    const spawn = createSpawnStub();

    await withSharedProcessExecutionSource({ spawn }, async (sharedProcessExecution) => {
      const writes = captureProcessWrites();
      try {
        const dryRunExitCode = await sharedProcessExecution.runShellCommand(
          "npm test",
          "/repo",
          { TOKEN: "1" },
          true
        );
        assert.equal(dryRunExitCode, 0);
        assert.equal(spawn.calls.length, 0);
        assert.deepEqual(writes.stdoutWrites, ["[dry-run] npm test\n"]);

        const closePending = sharedProcessExecution.runShellCommand(
          "npm run lint",
          "/repo",
          { TOKEN: "2" },
          false
        );
        assert.equal(spawn.calls.length, 1);
        assert.deepEqual(spawn.calls[0].args, [
          "npm run lint",
          {
            cwd: "/repo",
            env: { TOKEN: "2" },
            shell: true,
            stdio: "inherit"
          }
        ]);
        spawn.calls[0].child.emit("close", 7);
        assert.equal(await closePending, 7);

        const errorPending = sharedProcessExecution.runShellCommand(
          "bad-command",
          "/repo",
          {},
          false
        );
        assert.equal(spawn.calls.length, 2);
        spawn.calls[1].child.emit("error", new Error("spawn failed"));
        assert.equal(await errorPending, 1);
      } finally {
        writes.restore();
      }
    });
  }
);

serial(
  "shared process execution source runShellCommandCapture handles dry-run and capture limit floor",
  async () => {
    const spawn = createSpawnStub();

    await withSharedProcessExecutionSource({ spawn }, async (sharedProcessExecution) => {
      const writes = captureProcessWrites();
      try {
        const dryRunResult = await sharedProcessExecution.runShellCommandCapture(
          "echo dry",
          "/repo",
          { A: "1" },
          true,
          10
        );
        assert.deepEqual(dryRunResult, {
          exitCode: 0,
          stdout: "",
          stderr: "",
          combined: ""
        });
        assert.deepEqual(writes.stdoutWrites, ["[dry-run] echo dry\n"]);

        const pending = sharedProcessExecution.runShellCommandCapture(
          "echo live",
          "/repo",
          { B: "2" },
          false,
          0
        );

        assert.equal(spawn.calls.length, 1);
        assert.deepEqual(spawn.calls[0].args, [
          "echo live",
          {
            cwd: "/repo",
            env: { B: "2" },
            shell: true,
            stdio: ["inherit", "pipe", "pipe"]
          }
        ]);

        spawn.calls[0].child.stdout.emit("data", Buffer.from("ab", "utf8"));
        spawn.calls[0].child.stderr.emit("data", Buffer.from("xyz", "utf8"));
        spawn.calls[0].child.emit("close", 0);

        const captured = await pending;
        assert.deepEqual(captured, {
          exitCode: 0,
          stdout: "b",
          stderr: "z",
          combined: "b\nz"
        });
        assert.deepEqual(writes.stdoutWrites, ["[dry-run] echo dry\n", "ab"]);
        assert.deepEqual(writes.stderrWrites, ["xyz"]);
      } finally {
        writes.restore();
      }
    });
  }
);

serial(
  "shared process execution source runAgentCommand normalizes extra vars into template and env",
  async () => {
    const spawn = createSpawnStub();
    const fileVars = {
      path: "/repo/src/demo.ts",
      relpath: "src/demo.ts",
      dir: "/repo/src",
      name: "demo.ts",
      stem: "demo",
      ext: ".ts"
    };
    const templateCalls = {
      buildTemplateVars: [],
      renderCommandTemplate: [],
      buildProcessEnv: []
    };

    await withSharedProcessExecutionSource(
      {
        spawn,
        template: {
          buildTemplateVars: (absolutePath, cwd) => {
            templateCalls.buildTemplateVars.push({ absolutePath, cwd });
            return { ...fileVars };
          },
          renderCommandTemplate: (template, vars) => {
            templateCalls.renderCommandTemplate.push({ template, vars: { ...vars } });
            return `rendered::${vars.prompt}::${vars.scope}::${vars.mixed}`;
          },
          buildProcessEnv: (baseEnv, receivedFileVars) => {
            templateCalls.buildProcessEnv.push({
              baseEnv,
              fileVars: { ...receivedFileVars }
            });
            return {
              BASE: "env",
              RELPATH: receivedFileVars.relpath
            };
          }
        }
      },
      async (sharedProcessExecution) => {
        const pending = sharedProcessExecution.runAgentCommand({
          commandTemplate: "agent --prompt {prompt}",
          cwd: "/repo",
          filePath: "src/demo.ts",
          prompt: "Apply header",
          dryRun: false,
          extraVars: { Scope: "tests/unit", MiXeD: "value" }
        });

        assert.deepEqual(templateCalls.buildTemplateVars, [
          { absolutePath: "/repo/src/demo.ts", cwd: "/repo" }
        ]);
        assert.deepEqual(templateCalls.renderCommandTemplate, [
          {
            template: "agent --prompt {prompt}",
            vars: {
              prompt: "Apply header",
              ...fileVars,
              scope: "tests/unit",
              mixed: "value"
            }
          }
        ]);
        assert.equal(templateCalls.buildProcessEnv.length, 1);
        assert.equal(templateCalls.buildProcessEnv[0].baseEnv, process.env);
        assert.deepEqual(templateCalls.buildProcessEnv[0].fileVars, fileVars);

        assert.equal(spawn.calls.length, 1);
        assert.deepEqual(spawn.calls[0].args, [
          "rendered::Apply header::tests/unit::value",
          {
            cwd: "/repo",
            env: {
              BASE: "env",
              RELPATH: "src/demo.ts",
              AI_PROMPT: "Apply header",
              AI_SCOPE: "tests/unit",
              AI_MIXED: "value"
            },
            shell: true,
            stdio: "inherit"
          }
        ]);

        spawn.calls[0].child.emit("close", 0);
        assert.equal(await pending, 0);
      }
    );
  }
);
