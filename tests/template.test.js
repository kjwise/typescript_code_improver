const assert = require("node:assert/strict");
const test = require("node:test");
const {
  buildTemplateVars,
  renderCommandTemplate,
  renderTemplate
} = require("../dist/template");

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
