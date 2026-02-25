/**
 * Intent: Validate that candidate files contain the required intent-header labels in their preamble.
 * Purpose: Export `validateIntentHeader` to parse top-of-file comments and enforce required labels plus concise header length.
 * Mappings: `content` text -> `collectPreamble(...)` -> `string[]` validation errors (`[]` when valid); key deps: `DIRECTIVE_LINE`, `collectPreamble`.
 * Side effects: none.
 */
const DIRECTIVE_LINE = /^['"]use (client|server|strict)['"];?\s*$/i;

function collectPreamble(content: string): string {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (lines[0]?.startsWith("\uFEFF")) {
    lines[0] = lines[0].slice(1);
  }

  const out: string[] = [];
  let index = lines[0]?.startsWith("#!") ? 1 : 0;
  let inBlock = false;

  while (index < lines.length && index < 200) {
    const raw = lines[index] ?? "";
    const trimmed = raw.trim();

    if (!trimmed) {
      if (out.length === 0) {
        index += 1;
        continue;
      }
      out.push(raw);
      index += 1;
      continue;
    }

    if (!inBlock && DIRECTIVE_LINE.test(trimmed) && out.length === 0) {
      index += 1;
      continue;
    }

    const left = raw.trimStart();
    if (inBlock) {
      out.push(raw);
      if (raw.includes("*/")) {
        inBlock = false;
      }
      index += 1;
      continue;
    }
    if (left.startsWith("//")) {
      out.push(raw);
      index += 1;
      continue;
    }
    if (left.startsWith("/*")) {
      out.push(raw);
      inBlock = !raw.includes("*/");
      index += 1;
      continue;
    }

    break;
  }

  return out.join("\n").toLowerCase();
}

export function validateIntentHeader(content: string): string[] {
  const header = collectPreamble(content);
  const required = ["intent:", "purpose:", "mappings:"];
  for (const label of required) {
    if (!header.includes(label)) {
      return ["Missing top-of-file header with Intent:, Purpose:, and Mappings:."];
    }
  }

  const lines = header
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > 14) {
    return ["Header is too long; keep it concise."];
  }

  return [];
}
