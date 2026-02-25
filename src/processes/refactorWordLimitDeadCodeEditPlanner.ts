/**
 * Intent: Provide safe dead-code removal edit planning for word-limit refactor diagnostics.
 * Purpose: `buildSafeEditForDiagnostic` maps unused-symbol TypeScript diagnostics to minimal `TextEdit` removals.
 * Mappings: (`ts.Diagnostic`, `ts.SourceFile`) -> `TextEdit | null`; key deps are `typescript`, `UNUSED_DECLARATION_CODE`, and `UNUSED_IMPORT_DECLARATION_CODE`.
 * Side effects: none (pure source text/AST analysis, no fs/network/env/logging).
 */
import ts from "typescript";
import {
  TextEdit,
  UNUSED_DECLARATION_CODE,
  UNUSED_IMPORT_DECLARATION_CODE
} from "./refactorWordLimitDeadCodeHelpers";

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

export function buildSafeEditForDiagnostic(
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
