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
