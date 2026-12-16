import { DiffEngine } from './diff-engine';
import { DiffHunk } from './diff-types';
import { foldForeignChange } from './fold';
import { toLf } from '../utils/lines';

/** A pending hunk positioned in the text that is currently in the editor buffer. */
export interface LiveHunk {
  /** Id of the matching hunk of the review model: what accept / reject commands take. */
  id: string;
  newStart: number;
  newLines: number;
  oldLines: number;
  originalText: string;
  proposedText: string;
}

const engine = new DiffEngine();

/**
 * Re-locate the agent's pending hunks inside an editor buffer that differs from what the review
 * model last read from disk (you are typing). Your typing is folded into the baseline first; the
 * hunks that remain are matched back to the model's hunks by their text, one to one, so their ids
 * can be used for accept / reject. Returns undefined on any doubt (typing overlaps an agent edit,
 * a hunk cannot be matched, ...).
 */
export function locateAgentHunks(
  path: string,
  modelHunks: readonly DiffHunk[],
  baseline: string,
  savedOnDisk: string,
  buffer: string,
): LiveHunk[] | undefined {
  const base = toLf(baseline);
  const saved = toLf(savedOnDisk);
  const typed = toLf(buffer);
  const folded = saved === typed ? base : foldForeignChange(path, base, saved, typed);
  const live = engine.compute(path, folded, typed).hunks;

  const toLive = (l: DiffHunk, m: DiffHunk): LiveHunk => ({
    id: m.id,
    newStart: l.newStart,
    newLines: l.newLines,
    oldLines: l.oldLines,
    originalText: m.originalText,
    proposedText: m.proposedText,
  });

  // 1. identical text: unambiguous
  const pool = modelHunks.map((h) => ({ h, key: `${toLf(h.originalText)}\u0000${toLf(h.proposedText)}`, used: false }));
  const byText: LiveHunk[] = [];
  let allMatched = true;
  for (const l of live) {
    const m = pool.find((p) => !p.used && p.key === `${l.originalText}\u0000${l.proposedText}`);
    if (!m) {
      allMatched = false;
      break;
    }
    m.used = true;
    byText.push(toLive(l, m.h));
  }
  if (allMatched && pool.every((p) => p.used)) return byText;

  // 2. you edited inside an agent hunk, so its text changed: same hunks in the same order
  if (live.length === modelHunks.length) return live.map((l, i) => toLive(l, modelHunks[i]));
  return undefined;
}
