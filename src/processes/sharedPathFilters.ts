/**
 * Intent: Centralize shared path filters used to recognize test-related relative paths.
 * Purpose: Normalize separators and classify a relative path as likely test code.
 * Mappings: `filePath` -> `normalizeRelPath(filePath)`; `relPath` -> test-likelihood boolean via `isLikelyTestRelPath`.
 * Mappings: Depends on `node:path` (`path.sep`, `path.posix.basename`) and local test regex constants.
 * Side effects: none.
 */
import path from "node:path";

export function normalizeRelPath(filePath: string): string {
  return filePath.replaceAll(path.sep, "/");
}

const TEST_SEGMENT =
  /(^|\/)(?:__snapshots__|__tests__|cypress|e2e|specs?|tests?)(?=\/|$)/i;
const TEST_FILE =
  /(?:\.(?:test|spec|e2e|cy)|(?:^|[._-])(?:test|spec|e2e|cy))\.[^.]+$/i;

export function isLikelyTestRelPath(relPath: string): boolean {
  const normalized = normalizeRelPath(relPath);
  return TEST_SEGMENT.test(normalized) || TEST_FILE.test(path.posix.basename(normalized));
}
