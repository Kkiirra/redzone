import { DiffHunk } from './diff-types';

/** The first line with a letter or digit in it, so `}` and `);` do not stand for a whole change. Falls back to any non-blank line. */
function headline(text: string): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  return lines.find((l) => /[\p{L}\p{N}]/u.test(l)) ?? lines.find(Boolean) ?? '';
}

/**
 * One line that says what a change is, for the review list: the new code for an addition or a
 * replacement, the removed code (with a "−") for a deletion.
 */
export function hunkTitle(h: Pick<DiffHunk, 'originalText' | 'proposedText'>): string {
  const added = headline(h.proposedText);
  const removed = headline(h.originalText);
  if (!added) return removed ? `− ${removed}` : '(blank lines)';
  return added;
}
