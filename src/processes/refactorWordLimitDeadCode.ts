import { promises as fs } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { normalizeRelPath } from "./sharedPathFilters";

const UNUSED_DECLARATION_CODE = 6133;
const UNUSED_IMPORT_DECLARATION_CODE = 6192;
const MAX_PASS_COUNT = 8;

export type PreRefactorDeadCodeMode = "off" | "safe";

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

interface SinglePassResult {
  changedAbsPaths: string[];
  appliedEditCount: number;
  skippedDiagnostics: number;
}

export interface SafeDeadCodePrepassResult {
  changedRelPaths: string[];
  originalContentsByPath: Map<string, string>;
  appliedEditCount: number;
  skippedDiagnostics: number;
  previewChangedRelPaths: string[];
}

export function parsePreRefactorDeadCodeMode(
  rawValue: string | undefined
): PreRefactorDeadCodeMode {
  const normalized = rawValue?.trim().toLowerCase();
  if (!normalized || ["0", "off", "false", "no"].includes(normalized)) {
    return "off";
  }
  if (["1", "safe", "true", "yes"].includes(normalized)) {
    return "safe";
  }
  throw new Error(
    `PRE_REFACTOR_DEAD_CODE must be one of: off|safe (received: ${rawValue})`
  );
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

function createProgramWithUnusedDiagnostics(cwd: string): ts.Program {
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

function findNodeAtPosition(sourceFile: ts.SourceFile, position: number): ts.Node {
  let match: ts.Node = sourceFile;

  const visit = (node: ts.Node): void => {
    if (position < node.getFullStart() || position >= node.getEnd()) {
      return;
    }
    match = node;
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return match;
}

function findAncestor<T extends ts.Node>(
  node: ts.Node | undefined,
  predicate: (node: ts.Node) => node is T
): T | undefined {
  let current: ts.Node | undefined = node;
  while (current) {
    if (predicate(current)) {
      return current;
    }
    current = current.parent;
  }
  return undefined;
}

function includeTrailingLineBreak(text: string, end: number): number {
  let cursor = end;
  while (cursor < text.length && (text[cursor] === " " || text[cursor] === "\t")) {
    cursor += 1;
  }
  if (text.startsWith("\r\n", cursor)) {
    return cursor + 2;
  }
  if (text[cursor] === "\n") {
    return cursor + 1;
  }
  return end;
}

function editRemoveNodeWithTrailingLine(
  sourceFile: ts.SourceFile,
  node: ts.Node
): TextEdit {
  const start = node.getStart(sourceFile);
  const end = includeTrailingLineBreak(sourceFile.text, node.getEnd());
  return { start, end, replacement: "" };
}

function removeImportSpecifierEdit(
  sourceFile: ts.SourceFile,
  specifier: ts.ImportSpecifier
): TextEdit | null {
  const namedImports = specifier.parent;
  if (!ts.isNamedImports(namedImports)) {
    return null;
  }

  const elements = namedImports.elements;
  const index = elements.findIndex((entry) => entry === specifier);
  if (index < 0) {
    return null;
  }

  if (elements.length === 1) {
    const clause = namedImports.parent;
    if (!ts.isImportClause(clause)) {
      return null;
    }
    if (!clause.name) {
      return editRemoveNodeWithTrailingLine(sourceFile, clause.parent);
    }

    const text = sourceFile.text;
    const clauseStart = clause.getStart(sourceFile);
    let start = namedImports.getStart(sourceFile);
    while (start > clauseStart && (text[start - 1] === " " || text[start - 1] === "\t")) {
      start -= 1;
    }
    if (start > clauseStart && text[start - 1] === ",") {
      start -= 1;
      while (start > clauseStart && (text[start - 1] === " " || text[start - 1] === "\t")) {
        start -= 1;
      }
    }

    return {
      start,
      end: namedImports.getEnd(),
      replacement: ""
    };
  }

  const text = sourceFile.text;
  if (index < elements.length - 1) {
    let end = specifier.getEnd();
    while (end < text.length && (text[end] === " " || text[end] === "\t")) {
      end += 1;
    }
    if (end < text.length && text[end] === ",") {
      end += 1;
      while (end < text.length && (text[end] === " " || text[end] === "\t")) {
        end += 1;
      }
      return {
        start: specifier.getStart(sourceFile),
        end,
        replacement: ""
      };
    }
  }

  let start = specifier.getStart(sourceFile);
  const namedStart = namedImports.getStart(sourceFile);
  while (start > namedStart && (text[start - 1] === " " || text[start - 1] === "\t")) {
    start -= 1;
  }
  if (start > namedStart && text[start - 1] === ",") {
    start -= 1;
    while (start > namedStart && (text[start - 1] === " " || text[start - 1] === "\t")) {
      start -= 1;
    }
  }

  return {
    start,
    end: specifier.getEnd(),
    replacement: ""
  };
}

function removeDefaultImportNameEdit(
  sourceFile: ts.SourceFile,
  clause: ts.ImportClause
): TextEdit | null {
  if (!clause.name) {
    return null;
  }
  if (!clause.namedBindings) {
    return editRemoveNodeWithTrailingLine(sourceFile, clause.parent);
  }

  const text = sourceFile.text;
  const start = clause.name.getStart(sourceFile);
  let end = clause.name.getEnd();
  while (end < text.length && (text[end] === " " || text[end] === "\t")) {
    end += 1;
  }
  if (end >= text.length || text[end] !== ",") {
    return null;
  }
  end += 1;
  while (end < text.length && (text[end] === " " || text[end] === "\t")) {
    end += 1;
  }

  return { start, end, replacement: "" };
}

function removeNamespaceImportEdit(
  sourceFile: ts.SourceFile,
  namespaceImport: ts.NamespaceImport
): TextEdit | null {
  const clause = namespaceImport.parent;
  if (!ts.isImportClause(clause)) {
    return null;
  }
  if (!clause.name) {
    return editRemoveNodeWithTrailingLine(sourceFile, clause.parent);
  }

  const text = sourceFile.text;
  const clauseStart = clause.getStart(sourceFile);
  let start = namespaceImport.getStart(sourceFile);
  while (start > clauseStart && (text[start - 1] === " " || text[start - 1] === "\t")) {
    start -= 1;
  }
  if (start > clauseStart && text[start - 1] === ",") {
    start -= 1;
    while (start > clauseStart && (text[start - 1] === " " || text[start - 1] === "\t")) {
      start -= 1;
    }
  }

  return {
    start,
    end: namespaceImport.getEnd(),
    replacement: ""
  };
}

function removeUnusedVariableDeclarationEdit(
  sourceFile: ts.SourceFile,
  declaration: ts.VariableDeclaration
): TextEdit | null {
  if (declaration.initializer) {
    return null;
  }

  const declarationList = declaration.parent;
  if (!ts.isVariableDeclarationList(declarationList)) {
    return null;
  }
  if (declarationList.declarations.length !== 1) {
    return null;
  }

  const statement = declarationList.parent;
  if (!ts.isVariableStatement(statement)) {
    return null;
  }
  const hasBlockingModifier =
    statement.modifiers?.some(
      (modifier) =>
        modifier.kind === ts.SyntaxKind.ExportKeyword ||
        modifier.kind === ts.SyntaxKind.DeclareKeyword
    ) ?? false;
  if (hasBlockingModifier) {
    return null;
  }

  return editRemoveNodeWithTrailingLine(sourceFile, statement);
}

function buildSafeEditForDiagnostic(
  diagnostic: ts.Diagnostic,
  sourceFile: ts.SourceFile
): TextEdit | null {
  if (typeof diagnostic.start !== "number") {
    return null;
  }

  const node = findNodeAtPosition(sourceFile, diagnostic.start);

  if (diagnostic.code === UNUSED_IMPORT_DECLARATION_CODE) {
    const importDecl = findAncestor(node, ts.isImportDeclaration);
    return importDecl ? editRemoveNodeWithTrailingLine(sourceFile, importDecl) : null;
  }

  if (diagnostic.code !== UNUSED_DECLARATION_CODE) {
    return null;
  }

  const importSpecifier = findAncestor(node, ts.isImportSpecifier);
  if (importSpecifier) {
    return removeImportSpecifierEdit(sourceFile, importSpecifier);
  }

  const namespaceImport = findAncestor(node, ts.isNamespaceImport);
  if (namespaceImport) {
    return removeNamespaceImportEdit(sourceFile, namespaceImport);
  }

  const importClause = findAncestor(node, ts.isImportClause);
  if (importClause && importClause.name) {
    return removeDefaultImportNameEdit(sourceFile, importClause);
  }

  const importDecl = findAncestor(node, ts.isImportDeclaration);
  if (importDecl?.importClause?.namedBindings) {
    const namedBindings = importDecl.importClause.namedBindings;
    if (ts.isNamedImports(namedBindings) && namedBindings.elements.length === 1) {
      return editRemoveNodeWithTrailingLine(sourceFile, importDecl);
    }
  }

  const variableDeclaration = findAncestor(node, ts.isVariableDeclaration);
  if (variableDeclaration) {
    return removeUnusedVariableDeclarationEdit(sourceFile, variableDeclaration);
  }

  return null;
}

function addEdit(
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

function applyEdits(sourceText: string, edits: TextEdit[]): { text: string; appliedCount: number } {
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

function normalizeTargetSet(targetFiles: string[]): Set<string> {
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

function toRelPath(cwd: string, absPath: string): string {
  return normalizeRelPath(path.relative(cwd, absPath) || absPath);
}

async function runSingleSafePass(
  cwd: string,
  targetSet: Set<string>,
  apply: boolean,
  originalContentsByPath: Map<string, string>
): Promise<SinglePassResult> {
  if (targetSet.size === 0) {
    return { changedAbsPaths: [], appliedEditCount: 0, skippedDiagnostics: 0 };
  }

  const program = createProgramWithUnusedDiagnostics(cwd);
  const diagnostics = ts
    .getPreEmitDiagnostics(program)
    .filter(
      (diagnostic) =>
        diagnostic.code === UNUSED_DECLARATION_CODE ||
        diagnostic.code === UNUSED_IMPORT_DECLARATION_CODE
    );

  const editsByFile = new Map<string, Map<string, TextEdit>>();
  let skippedDiagnostics = 0;

  for (const diagnostic of diagnostics) {
    const file = diagnostic.file;
    if (!file) {
      continue;
    }

    const absPath = path.resolve(file.fileName);
    if (!targetSet.has(absPath)) {
      continue;
    }

    const edit = buildSafeEditForDiagnostic(diagnostic, file);
    if (!edit) {
      skippedDiagnostics += 1;
      continue;
    }

    addEdit(editsByFile, absPath, edit);
  }

  let appliedEditCount = 0;
  const changedAbsPaths: string[] = [];

  for (const [absPath, editsMap] of editsByFile.entries()) {
    const sourceFile = program.getSourceFile(absPath);
    if (!sourceFile) {
      continue;
    }

    const currentText = sourceFile.text;
    const { text: nextText, appliedCount } = applyEdits(currentText, Array.from(editsMap.values()));
    if (appliedCount === 0 || nextText === currentText) {
      continue;
    }

    if (!originalContentsByPath.has(absPath)) {
      originalContentsByPath.set(absPath, currentText);
    }

    if (apply) {
      await fs.writeFile(absPath, nextText, "utf8");
    }

    appliedEditCount += appliedCount;
    changedAbsPaths.push(absPath);
  }

  return {
    changedAbsPaths,
    appliedEditCount,
    skippedDiagnostics
  };
}

export async function runSafeDeadCodePrepass(
  cwd: string,
  targetFiles: string[]
): Promise<SafeDeadCodePrepassResult> {
  const normalizedCwd = path.resolve(cwd);
  const targetSet = normalizeTargetSet(targetFiles);
  const originalContentsByPath = new Map<string, string>();
  const changedAbsPaths = new Set<string>();
  let appliedEditCount = 0;
  let skippedDiagnostics = 0;

  for (let pass = 1; pass <= MAX_PASS_COUNT; pass += 1) {
    const passResult = await runSingleSafePass(
      normalizedCwd,
      targetSet,
      true,
      originalContentsByPath
    );
    appliedEditCount += passResult.appliedEditCount;
    skippedDiagnostics += passResult.skippedDiagnostics;
    for (const changedAbsPath of passResult.changedAbsPaths) {
      changedAbsPaths.add(changedAbsPath);
    }

    if (passResult.changedAbsPaths.length === 0) {
      break;
    }

    if (pass === MAX_PASS_COUNT) {
      throw new Error(
        `safe dead-code prepass did not converge after ${MAX_PASS_COUNT} passes`
      );
    }
  }

  const preview = await runSingleSafePass(
    normalizedCwd,
    targetSet,
    false,
    new Map<string, string>()
  );

  return {
    changedRelPaths: Array.from(changedAbsPaths)
      .map((absPath) => toRelPath(normalizedCwd, absPath))
      .sort((a, b) => a.localeCompare(b)),
    originalContentsByPath,
    appliedEditCount,
    skippedDiagnostics,
    previewChangedRelPaths: preview.changedAbsPaths
      .map((absPath) => toRelPath(normalizedCwd, absPath))
      .sort((a, b) => a.localeCompare(b))
  };
}

export async function restoreOriginalContents(
  contentsByPath: Map<string, string>
): Promise<void> {
  for (const [absPath, content] of contentsByPath.entries()) {
    await fs.writeFile(absPath, content, "utf8");
  }
}
