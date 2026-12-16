import * as path from 'path';
import { Minimatch } from 'minimatch';

/** Workspace-relative POSIX path, or undefined when `abs` lies outside `root`. */
export function toRelative(root: string, abs: string): string | undefined {
  const rel = path.relative(root, abs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  return rel.split(path.sep).join('/');
}

export function toAbsolute(root: string, rel: string): string {
  return path.join(root, ...rel.split('/'));
}

const compiled = new Map<string, Minimatch>();
function matcher(pattern: string): Minimatch {
  let m = compiled.get(pattern);
  if (!m) compiled.set(pattern, (m = new Minimatch(pattern, { dot: true })));
  return m;
}

/** First pattern matching `rel`, if any. Patterns are compiled once and cached (hot path). */
export function matchesAny(rel: string, patterns: readonly string[]): string | undefined {
  for (const p of patterns) {
    if (matcher(p).match(rel)) return p;
  }
  return undefined;
}

/** True if a directory (and therefore everything below it) is excluded. */
export function dirExcludedBy(relDir: string, patterns: readonly string[]): string | undefined {
  return matchesAny(`${relDir}/__probe__`, patterns);
}
