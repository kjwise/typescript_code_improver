/**
 * Intent: Execute one safe dead-code refactor pass for the word-limit pipeline's target files.
 * Purpose: `runSingleSafePass` gathers unused diagnostics and plans/applies safe text edits per file.
 * Mappings: `(cwd, targetSet, apply, originalContentsByPath)` -> `Promise<SinglePassResult>` using `createProgramWithUnusedDiagnostics`, `buildSafeEditForDiagnostic`, and `applyEdits`.
 * Side effects: Reads TypeScript source/program state; when `apply` is true, writes files via `fs.writeFile`; mutates `originalContentsByPath`.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { buildSafeEditForDiagnostic } from "./refactorWordLimitDeadCodeEditPlanner";
import {
  addEdit,
  applyEdits,
  createProgramWithUnusedDiagnostics,
  SinglePassResult,
  TextEdit,
  UNUSED_DECLARATION_CODE,
  UNUSED_IMPORT_DECLARATION_CODE
} from "./refactorWordLimitDeadCodeHelpers";

export async function runSingleSafePass(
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
