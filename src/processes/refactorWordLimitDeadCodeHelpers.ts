/**
 * Intent: Shared helpers for the dead-code refactor pass that removes unused locals/imports.
 * Purpose: Build unused-diagnostic TypeScript programs and provide deterministic edit/path utilities.
 * Mappings: `cwd` -> `ts.Program` via `createProgramWithUnusedDiagnostics`; `sourceText` + `TextEdit[]` -> `{ text, appliedCount }`.
 * Mappings: `targetFiles` -> absolute `.ts/.tsx` set via `normalizeTargetSet`; `cwd` + `absPath` -> normalized relative path via `toRelPath`.
 * Mappings: Key deps are `typescript`, `node:path`, and `normalizeRelPath`.
 * Side effects: Reads `tsconfig.json` and source files via `ts.sys`, reads `process.cwd()`, and throws on config/diagnostic errors.
 */
import path from "node:path";
import ts from "typescript";
import { normalizeRelPath } from "./sharedPathFilters";

export const UNUSED_DECLARATION_CODE = 6133;
export const UNUSED_IMPORT_DECLARATION_CODE = 6192;

export interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

export interface SinglePassResult {
  changedAbsPaths: string[];
  appliedEditCount: number;
  skippedDiagnostics: number;
}

function findTsConfigPath(cwd: string): string {
  const configPath = ts.findConfigFile(cwd, ts.sys.fileExists, "tsconfig.json");
  if (!configPath) {
    throw new Error("PRE_REFACTOR_DEAD_CODE=safe requires tsconfig.json");
  }
  return configPath;
}

function formatDiagnostics(diagnostics: readonly ts.Diagnostic[]): string {
  const host: ts.FormatDiagnosticsHost = {
    getCanonicalFileName: (fileName) => fileName,
    getCurrentDirectory: () => process.cwd(),
    getNewLine: () => "\n"
  };
  return ts.formatDiagnosticsWithColorAndContext(diagnostics, host).trim();
}

export function createProgramWithUnusedDiagnostics(cwd: string): ts.Program {
  const configPath = findTsConfigPath(cwd);
  const configResult = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configResult.error) {
    throw new Error(formatDiagnostics([configResult.error]));
  }

  const parsed = ts.parseJsonConfigFileContent(
    configResult.config,
    ts.sys,
    path.dirname(configPath),
    {
      noUnusedLocals: true,
      noUnusedParameters: true
    },
    configPath
  );

  if (parsed.errors.length > 0) {
    throw new Error(formatDiagnostics(parsed.errors));
  }

  return ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
}

export function addEdit(
  byFile: Map<string, Map<string, TextEdit>>,
  absPath: string,
  edit: TextEdit
): void {
  const editKey = `${edit.start}:${edit.end}:${edit.replacement}`;
  let edits = byFile.get(absPath);
  if (!edits) {
    edits = new Map<string, TextEdit>();
    byFile.set(absPath, edits);
  }
  edits.set(editKey, edit);
}

export function applyEdits(
  sourceText: string,
  edits: TextEdit[]
): { text: string; appliedCount: number } {
  const sorted = edits
    .slice()
    .sort((left, right) => right.start - left.start || right.end - left.end);

  let text = sourceText;
  let appliedCount = 0;
  let lastStart = Number.POSITIVE_INFINITY;

  for (const edit of sorted) {
    if (edit.end > lastStart || edit.start < 0 || edit.end < edit.start) {
      continue;
    }

    const before = text.slice(edit.start, edit.end);
    if (before === edit.replacement) {
      lastStart = edit.start;
      continue;
    }

    text = `${text.slice(0, edit.start)}${edit.replacement}${text.slice(edit.end)}`;
    appliedCount += 1;
    lastStart = edit.start;
  }

  return { text, appliedCount };
}

export function normalizeTargetSet(targetFiles: string[]): Set<string> {
  const set = new Set<string>();
  for (const filePath of targetFiles) {
    const normalized = path.resolve(filePath);
    const ext = path.extname(normalized).toLowerCase();
    if (ext === ".ts" || ext === ".tsx") {
      set.add(normalized);
    }
  }
  return set;
}

export function toRelPath(cwd: string, absPath: string): string {
  return normalizeRelPath(path.relative(cwd, absPath) || absPath);
}
