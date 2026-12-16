import { diffLines } from 'diff';
import { sha1 } from '../utils/hash';
import { splitLines } from '../utils/lines';
import { DiffHunk, FileDiff } from './diff-types';

const CONTEXT_LINES = 3;
/** Give up on pathological diffs and fall back to one whole-file hunk. */
const MAX_EDIT_LENGTH = 20000;

interface RawHunk {
  oldStart: number;
  newStart: number;
  orig: string[];
  prop: string[];
}

/**
 * Pure diff computation. No VS Code or file system access.
 * `original === undefined` means "file did not exist in the baseline",
 * `current === undefined` means "file does not exist now".
 */
export class DiffEngine {
  compute(filePath: string, original: string | undefined, current: string | undefined): FileDiff {
    if (original === undefined && current === undefined) {
      return { filePath, status: 'modified', additions: 0, deletions: 0, hunks: [], hasChanges: false };
    }
    if (original === undefined) {
      const lines = splitLines(current!);
      return {
        filePath,
        status: 'added',
        currentContent: current,
        additions: lines.length,
        deletions: 0,
        hunks: [this.makeHunk(filePath, { oldStart: 1, newStart: 1, orig: [], prop: lines }, [], [])],
        hasChanges: true,
      };
    }
    if (current === undefined) {
      const lines = splitLines(original);
      return {
        filePath,
        status: 'deleted',
        originalContent: original,
        additions: 0,
        deletions: lines.length,
        hunks: [this.makeHunk(filePath, { oldStart: 1, newStart: 1, orig: lines, prop: [] }, [], [])],
        hasChanges: true,
      };
    }
    if (original === current) {
      return {
        filePath,
        status: 'modified',
        originalContent: original,
        currentContent: current,
        additions: 0,
        deletions: 0,
        hunks: [],
        hasChanges: false,
      };
    }

    const oldLines = splitLines(original);
    const raws = compact(this.rawHunks(original, current), oldLines, splitLines(current));
    const hunks = raws.map((raw, i) => {
      const prevEnd = i === 0 ? 0 : raws[i - 1].oldStart - 1 + raws[i - 1].orig.length;
      const nextStart = i === raws.length - 1 ? oldLines.length : raws[i + 1].oldStart - 1;
      const start = raw.oldStart - 1;
      const end = start + raw.orig.length;
      const before = oldLines.slice(Math.max(prevEnd, start - CONTEXT_LINES), start);
      const after = oldLines.slice(end, Math.min(nextStart, end + CONTEXT_LINES));
      return this.makeHunk(filePath, raw, before, after);
    });
    return {
      filePath,
      status: 'modified',
      originalContent: original,
      currentContent: current,
      additions: hunks.reduce((n, h) => n + h.newLines, 0),
      deletions: hunks.reduce((n, h) => n + h.oldLines, 0),
      hunks,
      hasChanges: hunks.length > 0,
    };
  }

  private rawHunks(original: string, current: string): RawHunk[] {
    const changes = diffLines(original, current, { maxEditLength: MAX_EDIT_LENGTH });
    if (!changes) {
      return [{ oldStart: 1, newStart: 1, orig: splitLines(original), prop: splitLines(current) }];
    }
    const out: RawHunk[] = [];
    let oldLine = 1;
    let newLine = 1;
    let cur: RawHunk | undefined;
    for (const change of changes) {
      const lines = splitLines(change.value);
      if (!change.added && !change.removed) {
        if (cur) out.push(cur);
        cur = undefined;
        oldLine += lines.length;
        newLine += lines.length;
        continue;
      }
      cur ??= { oldStart: oldLine, newStart: newLine, orig: [], prop: [] };
      if (change.removed) {
        cur.orig.push(...lines);
        oldLine += lines.length;
      } else {
        cur.prop.push(...lines);
        newLine += lines.length;
      }
    }
    if (cur) out.push(cur);
    return out;
  }

  private makeHunk(filePath: string, raw: RawHunk, before: string[], after: string[]): DiffHunk {
    const originalText = raw.orig.join('');
    const proposedText = raw.prop.join('');
    return {
      id: sha1(`${filePath}\0${raw.oldStart}\0${originalText}\0${proposedText}`).slice(0, 12),
      oldStart: raw.oldStart,
      oldLines: raw.orig.length,
      newStart: raw.newStart,
      newLines: raw.prop.length,
      originalText,
      proposedText,
      status: 'pending',
      contextBefore: before,
      contextAfter: after,
    };
  }
}

/**
 * Normalize where pure insertions / deletions sit when they could equally be placed elsewhere (runs
 * of identical lines, typically blank lines). Like VS Code's own diff: slide such a block up as far
 * as it can go, and merge blocks that end up touching. Without this, the hunks (and the Accept /
 * Reject buttons anchored to them) can be split or shifted relative to the red/green blocks VS Code
 * draws. The result is an equivalent diff: applying it gives exactly the same text.
 */
function compact(raws: RawHunk[], oldLines: string[], newLines: string[]): RawHunk[] {
  const out: RawHunk[] = [];
  for (const raw of raws) {
    out.push({ oldStart: raw.oldStart, newStart: raw.newStart, orig: [...raw.orig], prop: [...raw.prop] });
    for (;;) {
      const cur = out[out.length - 1];
      const prev = out.length > 1 ? out[out.length - 2] : undefined;
      const prevOldEnd = prev ? prev.oldStart - 1 + prev.orig.length : 0; // 0-based, exclusive
      const prevNewEnd = prev ? prev.newStart - 1 + prev.prop.length : 0;
      slideUp(cur, oldLines, newLines, prevOldEnd, prevNewEnd);
      const touches = prev && cur.oldStart - 1 === prevOldEnd && cur.newStart - 1 === prevNewEnd;
      if (!touches) break;
      prev.orig.push(...cur.orig);
      prev.prop.push(...cur.prop);
      out.pop(); // merged into prev: try sliding the merged block too
    }
  }
  out.forEach((h, i) => settle(h, oldLines, newLines, out[i + 1]));
  return out;
}

function indentOf(line: string): number {
  let n = 0;
  while (n < line.length && (line[n] === ' ' || line[n] === '\t')) n++;
  return n;
}

/** VS Code's rating of a block edge before line `at`: the less the neighbours are indented, the better. */
function edgeScore(lines: string[], at: number): number {
  const above = at > 0 ? indentOf(lines[at - 1]) : 0;
  const below = at < lines.length ? indentOf(lines[at]) : 0;
  return 1000 - (above + below);
}

/**
 * A pure insertion or deletion next to identical lines (blank lines between functions) can be described
 * at several positions with the same result. `compact` leaves it as high as it goes; here it moves to
 * the position VS Code draws (best edges, topmost on a tie), so the Keep / Undo row lands under the block.
 */
function settle(h: RawHunk, oldLines: string[], newLines: string[], next?: RawHunk): void {
  const isDeletion = h.orig.length > 0 && h.prop.length === 0;
  const isInsertion = h.prop.length > 0 && h.orig.length === 0;
  if (!isDeletion && !isInsertion) return;

  const lines = isInsertion ? newLines : oldLines;
  const block = isInsertion ? h.prop : h.orig;
  const top = (isInsertion ? h.newStart : h.oldStart) - 1;
  const stopAt = next ? (isInsertion ? next.newStart : next.oldStart) - 1 : lines.length + 1;

  let bestShift = 0;
  let bestScore = edgeScore(lines, top) + edgeScore(lines, top + block.length);
  const slid = [...block];
  for (let shift = 1; top + shift + block.length < stopAt; shift++) {
    if (lines[top + shift - 1 + block.length] !== slid[0]) break;
    slid.push(slid.shift()!);
    const score = edgeScore(lines, top + shift) + edgeScore(lines, top + shift + block.length);
    if (score > bestScore) {
      bestScore = score;
      bestShift = shift;
    }
  }

  for (let i = 0; i < bestShift; i++) block.push(block.shift()!);
  h.oldStart += bestShift;
  h.newStart += bestShift;
}

function slideUp(h: RawHunk, oldLines: string[], newLines: string[], minOld: number, minNew: number): void {
  const deletion = h.orig.length > 0 && h.prop.length === 0;
  const insertion = h.prop.length > 0 && h.orig.length === 0;
  if (!deletion && !insertion) return;
  for (;;) {
    const o = h.oldStart - 1; // 0-based start in old
    const n = h.newStart - 1; // 0-based start in new
    if (o <= minOld || n <= minNew) return; // the line above belongs to the previous hunk / file start
    if (deletion) {
      if (oldLines[o - 1] !== h.orig[h.orig.length - 1]) return;
      h.orig = [oldLines[o - 1], ...h.orig.slice(0, -1)];
    } else {
      if (newLines[n - 1] !== h.prop[h.prop.length - 1]) return;
      h.prop = [newLines[n - 1], ...h.prop.slice(0, -1)];
    }
    h.oldStart--;
    h.newStart--;
  }
}
