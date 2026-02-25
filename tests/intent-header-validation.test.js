const assert = require("node:assert/strict");
const test = require("node:test");
const {
  validateIntentHeader
} = require("../dist/processes/intentHeadersGatedHeaderValidation");

test("validateIntentHeader accepts a minimal valid line-comment header", () => {
  const content = [
    "// Intent: keep module focused",
    "// Purpose: validate example",
    "// Mappings: input -> output",
    "export const value = 1;"
  ].join("\n");

  assert.deepEqual(validateIntentHeader(content), []);
});

test("validateIntentHeader accepts header after shebang and use directive", () => {
  const content = [
    "#!/usr/bin/env node",
    '"use strict";',
    "/**",
    " * Intent: run as script",
    " * Purpose: show behavior",
    " * Mappings: argv -> stdout",
    " */",
    "console.log('ok');"
  ].join("\n");

  assert.deepEqual(validateIntentHeader(content), []);
});

test("validateIntentHeader handles UTF-8 BOM prefix", () => {
  const content = [
    "\uFEFF/**",
    " * Intent: include bom",
    " * Purpose: still parse",
    " * Mappings: text -> result",
    " */",
    "export const bom = true;"
  ].join("\n");

  assert.deepEqual(validateIntentHeader(content), []);
});

test("validateIntentHeader rejects missing required labels", () => {
  const content = [
    "// Intent: only one label",
    "export const value = 1;"
  ].join("\n");

  assert.deepEqual(validateIntentHeader(content), [
    "Missing top-of-file header with Intent:, Purpose:, and Mappings:."
  ]);
});

test("validateIntentHeader rejects headers longer than 14 non-empty lines", () => {
  const lines = [
    "/**",
    " * Intent: long header",
    " * Purpose: line budget check",
    " * Mappings: test -> result"
  ];
  for (let index = 0; index < 12; index += 1) {
    lines.push(` * extra detail ${index + 1}`);
  }
  lines.push(" */", "export const value = 1;");
  const content = lines.join("\n");

  assert.deepEqual(validateIntentHeader(content), [
    "Header is too long; keep it concise."
  ]);
});

test("validateIntentHeader ignores later comments after first code line", () => {
  const content = [
    "const bootstrap = true;",
    "// Intent: too late",
    "// Purpose: too late",
    "// Mappings: too late"
  ].join("\n");

  assert.deepEqual(validateIntentHeader(content), [
    "Missing top-of-file header with Intent:, Purpose:, and Mappings:."
  ]);
});
