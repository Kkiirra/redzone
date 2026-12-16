import { DiffEngine } from './diff-engine';
import { splitLines, toLf } from '../utils/lines';

const engine = new DiffEngine();

/**
 * Three-way merge of "someone else's" edit into the baseline.
 *
 *   baseline B ──agent──▶ previous S ──someone else (you, prettier, ...)──▶ next T
 *
 * Wanted: a new baseline B' such that diff(B', T) shows only what the agent did.
 *
 * Line numbers make this exact, no text search: the agent's hunks tell how every line of S maps
 * back to B (lines outside the agent's hunks differ only by a running offset). A foreign hunk that
 * lies outside every agent hunk is applied to B at the mapped position. A foreign hunk that
 * overlaps an agent hunk is left alone: it is an edit of the proposed text and stays part of that
 * hunk, exactly like editing inside a pending AI change. Touching (adjacent) is fine, not an overlap.
 * A hunk whose mapped position does not hold the expected text is also left alone, never guessed.
 */
export function foldForeignChange(path: string, baseline: string, previous: string, next: string): string {
  const user = engine.compute(path, previous, next).hunks;
  if (user.length === 0) return baseline;
  const agent = engine.compute(path, baseline, previous).hunks.map((h) => ({
    start: h.newStart - 1,
    end: h.newStart - 1 + h.newLines,
    shift: h.oldLines - h.newLines,
  }));

  const entangled = (s0: number, s1: number, a: { start: number; end: number }): boolean => {
    if (s0 === s1) {
      // pure insertion: strictly inside the agent's text, or exactly where the agent removed text
      // (typically putting the removed lines back = undoing that agent change, not a new line)
      return a.start === a.end ? s0 === a.start : a.start < s0 && s0 < a.end;
    }
    if (a.start === a.end) return s0 < a.start && a.start < s1; // agent removed text exactly in the middle of the range
    return s0 < a.end && a.start < s1; // ranges overlap
  };

  const lines = splitLines(baseline);
  const apply: { at: number; remove: number; insert: string }[] = [];
  for (const u of user) {
    const s0 = u.oldStart - 1;
    const s1 = s0 + u.oldLines;
    if (agent.some((a) => entangled(s0, s1, a))) continue;
    let shift = 0;
    for (const a of agent) if (a.end <= s0) shift += a.shift;
    const at = s0 + shift;
    if (lines.slice(at, at + u.oldLines).join('') !== u.originalText) continue; // safety net
    apply.push({ at, remove: u.oldLines, insert: u.proposedText });
  }
  if (apply.length === 0) return baseline;

  apply.sort((x, y) => y.at - x.at); // bottom-up: earlier positions stay valid
  for (const a of apply) lines.splice(a.at, a.remove, ...splitLines(a.insert));
  return lines.join('');
}

/**
 * What the diff's left side should show while you have unsaved typing in the file: the baseline with
 * your typing already folded in (as it will be after you save), so only the agent's hunks stay
 * highlighted. Display only: nothing is stored.
 */
export function liveBaseline(path: string, baseline: string, savedOnDisk: string, buffer: string): string {
  const saved = toLf(savedOnDisk);
  const typed = toLf(buffer);
  if (saved === typed) return baseline;
  return foldForeignChange(path, toLf(baseline), saved, typed);
}
