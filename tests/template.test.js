const assert = require("node:assert/strict");
const fsSync = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");
const {
  buildTemplateVars,
  renderCommandTemplate,
  renderTemplate
} = require("../dist/template");

const TOOL_ROOT = path.resolve(__dirname, "..");
const TEMPLATE_SOURCE_MODULE_PATH = path.join(TOOL_ROOT, "src", "template.ts");

function loadTemplateSourceModule() {
  const sourceText = fsSync.readFileSync(TEMPLATE_SOURCE_MODULE_PATH, "utf8");
  const { outputText } = ts.transpileModule(sourceText, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true
    },
    fileName: TEMPLATE_SOURCE_MODULE_PATH
  });
  const sourceModule = new Module(TEMPLATE_SOURCE_MODULE_PATH, module);
  sourceModule.filename = TEMPLATE_SOURCE_MODULE_PATH;
  sourceModule.paths = Module._nodeModulePaths(path.dirname(TEMPLATE_SOURCE_MODULE_PATH));
  sourceModule._compile(outputText, TEMPLATE_SOURCE_MODULE_PATH);
  return sourceModule.exports;
}

test("buildTemplateVars returns stable path tokens", () => {
  const vars = buildTemplateVars("/tmp/demo/src/file.ts", "/tmp/demo");
  assert.equal(vars.path, "/tmp/demo/src/file.ts");
  assert.equal(vars.relpath, "src/file.ts");
  assert.equal(vars.dir, "/tmp/demo/src");
  assert.equal(vars.name, "file.ts");
  assert.equal(vars.stem, "file");
  assert.equal(vars.ext, ".ts");
});

test("renderCommandTemplate shell-escapes substituted values", () => {
  const command = renderCommandTemplate("echo {path} {name}", {
    path: "/tmp/a b/c'd.ts",
    name: "x y.ts"
  });

  assert.equal(command, "echo '/tmp/a b/c'\"'\"'d.ts' 'x y.ts'");
});

test("renderTemplate keeps unknown tokens untouched", () => {
  const rendered = renderTemplate("echo {relpath} {missing}", {
    path: "/tmp/file.ts",
    relpath: "file.ts",
    dir: "/tmp",
    name: "file.ts",
    stem: "file",
    ext: ".ts"
  });
  assert.equal(rendered, "echo file.ts {missing}");
});

test(
  "template source buildTemplateVars falls back to file base when relative path is empty",
  () => {
    const { buildTemplateVars: buildTemplateVarsSource } = loadTemplateSourceModule();
    const vars = buildTemplateVarsSource(
      "/tmp/demo/src/file.ts",
      "/tmp/demo/src/file.ts"
    );

    assert.equal(vars.path, "/tmp/demo/src/file.ts");
    assert.equal(vars.relpath, "file.ts");
    assert.equal(vars.dir, "/tmp/demo/src");
    assert.equal(vars.name, "file.ts");
    assert.equal(vars.stem, "file");
    assert.equal(vars.ext, ".ts");
  }
);

test(
  "template source renderCommandTemplate escapes strings and keeps unsupported tokens untouched",
  () => {
    const { renderCommandTemplate: renderCommandTemplateSource } =
      loadTemplateSourceModule();
    const command = renderCommandTemplateSource(
      "run {PATH} {missing} {count} {quoted}",
      {
        path: "/tmp/a b/demo.ts",
        count: 42,
        quoted: "o'hare"
      }
    );

    assert.equal(
      command,
      "run '/tmp/a b/demo.ts' {missing} {count} 'o'\"'\"'hare'"
    );
  }
);

test(
  "template source renderTemplate replaces known placeholders and keeps unknown placeholders",
  () => {
    const { renderTemplate: renderTemplateSource } = loadTemplateSourceModule();
    const rendered = renderTemplateSource("x={path} y={unknown}", {
      path: "/tmp/demo/file.ts",
      relpath: "file.ts",
      dir: "/tmp/demo",
      name: "file.ts",
      stem: "file",
      ext: ".ts"
    });
    assert.equal(rendered, "x=/tmp/demo/file.ts y={unknown}");
  }
);

test("template source buildProcessEnv overlays AI file variables", () => {
  const { buildProcessEnv, buildTemplateVars: buildTemplateVarsSource } =
    loadTemplateSourceModule();
  const sourceEnv = {
    KEEP: "1",
    AI_FILE_PATH: "stale",
    AI_FILE_EXT: ".old"
  };
  const vars = buildTemplateVarsSource("/tmp/repo/src/demo.test.ts", "/tmp/repo");
  const nextEnv = buildProcessEnv(sourceEnv, vars);

  assert.notEqual(nextEnv, sourceEnv);
  assert.equal(nextEnv.KEEP, "1");
  assert.equal(nextEnv.AI_FILE_PATH, "/tmp/repo/src/demo.test.ts");
  assert.equal(nextEnv.AI_FILE_RELPATH, "src/demo.test.ts");
  assert.equal(nextEnv.AI_FILE_DIR, "/tmp/repo/src");
  assert.equal(nextEnv.AI_FILE_NAME, "demo.test.ts");
  assert.equal(nextEnv.AI_FILE_STEM, "demo.test");
  assert.equal(nextEnv.AI_FILE_EXT, ".ts");
  assert.equal(sourceEnv.AI_FILE_PATH, "stale");
  assert.equal(sourceEnv.AI_FILE_EXT, ".old");
  assert.equal(sourceEnv.AI_FILE_RELPATH, undefined);
});
