import fs from "node:fs";
import path from "node:path";

export const ALLOWED_FRAME_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".svg"
]);

export function canonicalizePath(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  let real = resolved;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    real = resolved;
  }
  if (process.platform === "win32") {
    real = real.replace(/^\\\\\?\\/, "");
    if (/^[a-z]:/.test(real)) {
      real = real[0].toUpperCase() + real.slice(1);
    }
  }
  return real;
}

function normalizeForComparison(p: string): string {
  const canon = canonicalizePath(p);
  const trimmed =
    canon.length > 3 && (canon.endsWith("\\") || canon.endsWith("/"))
      ? canon.slice(0, -1)
      : canon;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

export function isPathWithinRoots(
  candidatePath: string,
  allowedRoots: readonly string[]
): boolean {
  const target = normalizeForComparison(candidatePath);
  const sep = process.platform === "win32" ? "\\" : path.sep;
  for (const rawRoot of allowedRoots) {
    const root = normalizeForComparison(rawRoot);
    if (target === root) {
      return true;
    }
    const rootWithSep = root.endsWith(sep) ? root : root + sep;
    if (target.startsWith(rootWithSep)) {
      return true;
    }
  }
  return false;
}

export function normalizeRepoRelativePath(rawPath: string): string {
  let p = rawPath.trim().replace(/\\/g, "/");
  while (p.startsWith("./")) {
    p = p.slice(2);
  }
  p = p.replace(/^\/+/, "").replace(/\/+/g, "/");
  if (p.length > 1 && p.endsWith("/")) {
    p = p.slice(0, -1);
  }
  return p;
}

function foldCase(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function isWildcardPattern(pattern: string): boolean {
  return /[*?]/.test(pattern);
}

function extractStaticPrefix(pattern: string): string {
  const norm = normalizeRepoRelativePath(pattern);
  const wildcardIdx = norm.search(/[*?]/);
  if (wildcardIdx === -1) {
    return norm;
  }
  const before = norm.slice(0, wildcardIdx);
  return before.endsWith("/") ? before.slice(0, -1) : before;
}

function matchesGlobNative(candidatePath: string, pattern: string): boolean {
  const target = foldCase(normalizeRepoRelativePath(candidatePath));
  const pat = foldCase(normalizeRepoRelativePath(pattern));
  if (!target || !pat) {
    return false;
  }
  if (pat === "**" || pat === "*") {
    return true;
  }
  if (path.posix.matchesGlob(target, pat)) {
    return true;
  }
  // Treat trailing "/**" as also matching nested files directly under prefix
  if (pat.endsWith("/**")) {
    const dir = pat.slice(0, -3);
    return target === dir || target.startsWith(dir + "/");
  }
  return false;
}

export function doOwnedPatternsOverlap(patternA: string, patternB: string): boolean {
  const normA = normalizeRepoRelativePath(patternA);
  const normB = normalizeRepoRelativePath(patternB);
  if (!normA || !normB) {
    return false;
  }
  const cmpA = foldCase(normA);
  const cmpB = foldCase(normB);
  if (cmpA === cmpB) {
    return true;
  }
  if (!isWildcardPattern(normA) && matchesGlobNative(normA, normB)) {
    return true;
  }
  if (!isWildcardPattern(normB) && matchesGlobNative(normB, normA)) {
    return true;
  }
  if (!isWildcardPattern(normA) && !isWildcardPattern(normB)) {
    return cmpA.startsWith(cmpB + "/") || cmpB.startsWith(cmpA + "/");
  }

  const prefixA = foldCase(extractStaticPrefix(normA));
  const prefixB = foldCase(extractStaticPrefix(normB));
  if (!prefixA || !prefixB) {
    return true;
  }
  return (
    prefixA === prefixB ||
    prefixA.startsWith(prefixB + "/") ||
    prefixB.startsWith(prefixA + "/")
  );
}

export function findOverlappingOwnedPaths(
  requestedPatterns: readonly string[],
  existingLeases: ReadonlyArray<{ instanceId: string; patterns: readonly string[] }>
): Array<{
  requestedPattern: string;
  existingPattern: string;
  instanceId: string;
}> {
  const conflicts: Array<{
    requestedPattern: string;
    existingPattern: string;
    instanceId: string;
  }> = [];
  for (const req of requestedPatterns) {
    for (const lease of existingLeases) {
      for (const existing of lease.patterns) {
        if (doOwnedPatternsOverlap(req, existing)) {
          conflicts.push({
            requestedPattern: req,
            existingPattern: existing,
            instanceId: lease.instanceId
          });
        }
      }
    }
  }
  return conflicts;
}

export function matchesOwnedPaths(
  repoRelativePath: string,
  ownedPaths: readonly string[]
): boolean {
  const norm = normalizeRepoRelativePath(repoRelativePath);
  if (!norm) {
    return false;
  }
  for (const rawPattern of ownedPaths) {
    const pat = normalizeRepoRelativePath(rawPattern);
    if (!pat) {
      continue;
    }
    if (!isWildcardPattern(pat)) {
      const cmpPath = foldCase(norm);
      const cmpPat = foldCase(pat);
      if (cmpPath === cmpPat || cmpPath.startsWith(cmpPat + "/")) {
        return true;
      }
      continue;
    }
    if (matchesGlobNative(norm, pat)) {
      return true;
    }
  }
  return false;
}

export const isFileMatchedByOwnedPaths = matchesOwnedPaths;

export function hasPathTraversal(rawPath: string): boolean {
  const segments = rawPath.trim().replace(/\\/g, "/").split("/");
  return segments.includes("..");
}

/**
 * Derive concrete repo-relative writable directory roots when every owned_paths
 * pattern can be bounded to a directory subtree under workspacePath.
 * Returns null if any pattern targets the repo root or uses a leading wildcard.
 */
export function deriveOwnedWritableRoots(
  workspacePath: string,
  ownedPaths: readonly string[]
): string[] | null {
  if (ownedPaths.length === 0) {
    return null;
  }
  const dirs = new Set<string>();
  for (const raw of ownedPaths) {
    if (hasPathTraversal(raw)) {
      return null;
    }
    const norm = normalizeRepoRelativePath(raw);
    if (!norm || norm.startsWith("*") || norm.startsWith("?")) {
      return null;
    }
    const prefix = extractStaticPrefix(norm);
    if (!prefix) {
      return null;
    }
    const resolved = path.resolve(workspacePath, prefix);
    if (!isPathWithinRoots(resolved, [workspacePath])) {
      return null;
    }
    // If prefix points to a file (not existing dir and has extension or non-wildcard file),
    // use its parent directory only if it's still strictly inside workspacePath (not workspace root itself).
    let dirCandidate = resolved;
    const isWildcard = isWildcardPattern(norm);
    if (!isWildcard) {
      try {
        if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
          dirCandidate = resolved;
        } else {
          dirCandidate = path.dirname(resolved);
        }
      } catch {
        dirCandidate = path.dirname(resolved);
      }
    }
    if (
      !isPathWithinRoots(dirCandidate, [workspacePath]) ||
      normalizeForComparison(dirCandidate) === normalizeForComparison(workspacePath)
    ) {
      return null;
    }
    dirs.add(dirCandidate);
  }
  return dirs.size > 0 ? [...dirs] : null;
}
