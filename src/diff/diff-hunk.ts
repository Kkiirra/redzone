import { splitLines } from '../utils/lines';
import { DiffHunk } from './diff-types';

export class PatchConflictError extends Error {
  constructor(
    public readonly reason: 'baseline-mismatch' | 'not-found' | 'ambiguous',
    message: string,
  ) {
    super(message);
    this.name = 'PatchConflictError';
  }
}

function eq(a: string[], b: string[], offset: number): boolean {
  if (offset < 0 || offset + b.length > a.length) return false;
  for (let i = 0; i < b.length; i++) if (a[offset + i] !== b[i]) return false;
  return true;
}

/**
 * Accepting a hunk = folding it into the baseline.
 * Verifies that the baseline still contains the hunk's original text at the expected position.
 */
export function applyHunkToBaseline(baseline: string, hunk: DiffHunk): string {
  const lines = splitLines(baseline);
  const start = hunk.oldStart - 1;
  const orig = splitLines(hunk.originalText);
  if (!eq(lines, orig, start)) {
    throw new PatchConflictError('baseline-mismatch', 'The baseline no longer matches this hunk.');
  }
  return [...lines.slice(0, start), ...splitLines(hunk.proposedText), ...lines.slice(start + orig.length)].join('');
}

/**
 * Rejecting a hunk = restoring its original text inside the *current* file contents.
 *
 * Strategy (never guesses):
 *  1. the proposed block + context sits exactly where the diff said -> use it;
 *  2. otherwise search the whole file for the block with its context; exactly one hit -> use it;
 *  3. otherwise search for the block alone (only if non-empty); exactly one hit -> use it;
 *  4. anything else is reported as a conflict.
 */
export function revertHunkInCurrent(current: string, hunk: DiffHunk): string {
  const lines = splitLines(current);
  const block = splitLines(hunk.proposedText);
  const { contextBefore: before, contextAfter: after } = hunk;
  const blockAt = (i: number) => eq(lines, block, i);
  const withContextAt = (i: number) => blockAt(i) && eq(lines, before, i - before.length) && eq(lines, after, i + block.length);

  const expected = hunk.newStart - 1;
  const last = lines.length - block.length;
  let at = withContextAt(expected) ? expected : findOnly(last, withContextAt);
  if (at === undefined && block.length > 0) at = findOnly(last, blockAt);
  if (at === undefined) {
    throw new PatchConflictError('not-found', 'The hunk could not be located in the current file.');
  }
  return [...lines.slice(0, at), ...splitLines(hunk.originalText), ...lines.slice(at + block.length)].join('');
}

/** The single position in 0..last where `matches` holds: undefined if none, a conflict if more than one. */
function findOnly(last: number, matches: (i: number) => boolean): number | undefined {
  let found: number | undefined;
  for (let i = 0; i <= last; i++) {
    if (!matches(i)) continue;
    if (found !== undefined) throw new PatchConflictError('ambiguous', 'The hunk matches more than one location in the file.');
    found = i;
  }
  return found;
}
