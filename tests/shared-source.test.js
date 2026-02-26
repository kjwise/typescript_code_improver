const assert = require("node:assert/strict");
const fsSync = require("node:fs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

const TOOL_ROOT = path.resolve(__dirname, "..");
const SHARED_SOURCE_MODULE_PATH = path.join(
  TOOL_ROOT,
  "src",
  "processes",
  "shared.ts"
);

function serial(name, fn) {
  return test(name, { concurrency: false }, fn);
}

function clearModuleCacheEntry(modulePath) {
  try {
    delete require.cache[require.resolve(modulePath)];
  } catch {}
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

async function withSharedSource(fn) {
  return withTypeScriptRequire(async () => {
    clearModuleCacheEntry(SHARED_SOURCE_MODULE_PATH);
    const shared = require(SHARED_SOURCE_MODULE_PATH);
    try {
      return await fn(shared);
    } finally {
      clearModuleCacheEntry(SHARED_SOURCE_MODULE_PATH);
    }
  });
}

serial("shared source parses csv, booleans, and positive integers", async () => {
  await withSharedSource(async (shared) => {
    assert.deepEqual(shared.splitCsv(undefined), []);
    assert.deepEqual(shared.splitCsv(" alpha , ,beta,, gamma "), [
      "alpha",
      "beta",
      "gamma"
    ]);

    assert.deepEqual(shared.normalizeExtensions(["TS", ".Js", "cJs"]), [
      ".ts",
      ".js",
      ".cjs"
    ]);

    assert.equal(shared.parseBoolean(undefined, true), true);
    assert.equal(shared.parseBoolean("ON", false), true);
    assert.equal(shared.parseBoolean("nO", true), false);
    assert.equal(shared.parseBoolean("maybe", false), false);

    assert.equal(shared.parsePositiveInt(undefined, 7), 7);
    assert.equal(shared.parsePositiveInt("abc", 7), 7);
    assert.equal(shared.parsePositiveInt("0", 7), 7);
    assert.equal(shared.parsePositiveInt("15", 7), 15);
  });
});

serial("shared source resolves traversal options with defaults and overrides", async () => {
  await withSharedSource(async (shared) => {
    const defaults = shared.resolveTraversalOptions({});
    assert.deepEqual(defaults, {
      targets: ["."],
      extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
      ignoreNames: ["node_modules", "dist", ".git"]
    });

    const custom = shared.resolveTraversalOptions({
      TARGETS: " src , tests ",
      EXT: "TS,.Js",
      IGNORE: "dist, tmp"
    });
    assert.deepEqual(custom, {
      targets: ["src", "tests"],
      extensions: [".ts", ".js"],
      ignoreNames: ["dist", "tmp"]
    });
  });
});

serial("shared source text helpers and template rendering are deterministic", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-shared-text-"));
  const filePath = path.join(tempDir, "sample.txt");
  const content = "alpha\r\nbeta \uFF11\uFF12\uFF13 _ok\n";

  try {
    await fs.writeFile(filePath, content, "utf8");

    await withSharedSource(async (shared) => {
      assert.equal(shared.getToolRoot(), TOOL_ROOT);
      assert.equal(await shared.readFileText(filePath), content);
      assert.equal(shared.deterministicWordCount(content), 4);
      assert.equal(shared.deterministicWordCount("... -- !"), 0);
      assert.equal(await shared.countWordsInFile(filePath), 4);

      const rendered = shared.renderPromptTemplate(
        "A={{A}} B={{MISSING}} C={{C_1}}",
        { A: "x", C_1: "z" }
      );
      assert.equal(rendered, "A=x B={{MISSING}} C=z");
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

serial("shared source findGitRoot discovers repos and returns null outside repos", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-shared-git-root-"));

  try {
    const repoDir = path.join(tempDir, "repo");
    const nestedDir = path.join(repoDir, "src", "deep");
    const plainDir = path.join(tempDir, "plain");
    await fs.mkdir(path.join(repoDir, ".git"), { recursive: true });
    await fs.mkdir(nestedDir, { recursive: true });
    await fs.mkdir(plainDir, { recursive: true });

    await withSharedSource(async (shared) => {
      assert.equal(await shared.findGitRoot(nestedDir), repoDir);
      assert.equal(await shared.findGitRoot(plainDir), null);
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

serial("shared source resolveRepoCwd honors hints and fallback behavior", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-shared-repo-cwd-"));

  try {
    const workspaceDir = path.join(tempDir, "workspace");
    const repoDir = path.join(workspaceDir, "repo");
    const repoSrcDir = path.join(repoDir, "src");
    const plainDir = path.join(workspaceDir, "plain");
    await fs.mkdir(path.join(repoDir, ".git"), { recursive: true });
    await fs.mkdir(repoSrcDir, { recursive: true });
    await fs.mkdir(plainDir, { recursive: true });

    await withSharedSource(async (shared) => {
      assert.equal(
        await shared.resolveRepoCwd({ REPO_ROOT: " repo/src " }, workspaceDir),
        repoDir
      );

      const hintedNoGitPath = path.resolve(workspaceDir, "missing/subdir");
      assert.equal(
        await shared.resolveRepoCwd(
          { REPO_ROOT: "missing/subdir" },
          workspaceDir
        ),
        hintedNoGitPath
      );

      assert.equal(await shared.resolveRepoCwd({}, repoSrcDir), repoDir);
      assert.equal(await shared.resolveRepoCwd({}, plainDir), plainDir);
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

serial("shared source prompt loader returns raw text when no base directive applies", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-shared-prompt-raw-"));

  try {
    const blankPromptPath = path.join(tempDir, "blank.md");
    const plainPromptPath = path.join(tempDir, "plain.md");
    const blankRaw = "   \n\t\n";
    const plainRaw = "# Prompt\nBody line\n";
    await fs.writeFile(blankPromptPath, blankRaw, "utf8");
    await fs.writeFile(plainPromptPath, plainRaw, "utf8");

    await withSharedSource(async (shared) => {
      assert.equal(
        await shared.loadPromptTemplateFromFile(blankPromptPath, tempDir, {}),
        blankRaw
      );
      assert.equal(
        await shared.loadPromptTemplateFromFile(plainPromptPath, tempDir, {}),
        plainRaw
      );
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

serial("shared source prompt loader injects task body into relative base marker", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-shared-prompt-base-"));

  try {
    const promptsDir = path.join(tempDir, "prompts");
    await fs.mkdir(promptsDir, { recursive: true });

    const basePath = path.join(promptsDir, "_base.md");
    const promptPath = path.join(promptsDir, "task.md");
    await fs.writeFile(basePath, "Intro\n{{TASK_BODY}}\nOutro\n", "utf8");
    await fs.writeFile(
      promptPath,
      "\n<!-- base: _base.md -->\n\nBody line 1\nBody line 2",
      "utf8"
    );

    await withSharedSource(async (shared) => {
      const rendered = await shared.loadPromptTemplateFromFile(promptPath, tempDir, {});
      assert.equal(rendered, "Intro\nBody line 1\nBody line 2\nOutro\n");
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

serial("shared source prompt loader supports env base override and absolute base paths", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tsci-shared-prompt-env-"));

  try {
    const cwdDir = path.join(tempDir, "cwd");
    const promptsDir = path.join(tempDir, "prompts");
    await fs.mkdir(cwdDir, { recursive: true });
    await fs.mkdir(promptsDir, { recursive: true });

    const envBasePath = path.join(cwdDir, "env-base.md");
    const envPromptPath = path.join(promptsDir, "env-task.md");
    await fs.writeFile(envBasePath, "ENV BASE\n", "utf8");
    await fs.writeFile(envPromptPath, "<!-- base: ignored.md -->\nEnv body", "utf8");

    const absoluteBasePath = path.join(tempDir, "absolute-base.md");
    const absolutePromptPath = path.join(promptsDir, "absolute-task.md");
    await fs.writeFile(absoluteBasePath, "ABS\n{{TASK_BODY}}", "utf8");
    await fs.writeFile(
      absolutePromptPath,
      `<!-- base: ${absoluteBasePath} -->\nAbsolute body`,
      "utf8"
    );

    await withSharedSource(async (shared) => {
      const envRendered = await shared.loadPromptTemplateFromFile(envPromptPath, cwdDir, {
        PROMPT_BASE_FILE: "env-base.md"
      });
      assert.equal(envRendered, "ENV BASE\n\nEnv body");

      const absoluteRendered = await shared.loadPromptTemplateFromFile(
        absolutePromptPath,
        cwdDir,
        {}
      );
      assert.equal(absoluteRendered, "ABS\nAbsolute body");
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
