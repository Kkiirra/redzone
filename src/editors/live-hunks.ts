import * as vscode from 'vscode';
import { ReviewManager } from '../core/review-manager';
import { LiveHunk, locateAgentHunks } from '../diff/locate';
import { ChangedFile } from '../types/changed-file';
import { toLf } from '../utils/lines';
import { toRelative } from '../utils/path-utils';

export interface LiveHunks {
  rel: string;
  entry: ChangedFile;
  hunks: LiveHunk[];
}

/** Last good answer per document, kept briefly while the editor catches up with a write to disk. */
const lastGood = new WeakMap<vscode.TextDocument, LiveHunks>();
/** When a clean document first started to differ from the model (editor not yet reloaded). */
const mismatchSince = new WeakMap<vscode.TextDocument, number>();
const CATCH_UP_MS = 1500;
const cache = new WeakMap<vscode.TextDocument, { version: number; entry: ChangedFile; baselineText: string; result: LiveHunks | undefined }>();

/**
 * Where are the agent's pending hunks in this open document?
 *  - buffer equals what the review model last read from disk: its hunks, as they are;
 *  - you have unsaved typing (Claude-only mode): your typing is folded into the baseline and the
 *    agent's hunks are re-located in the buffer, so Accept / Reject stay put and keep working while
 *    you type. The hunks are matched back to the model's by their text; any doubt -> undefined.
 */
export async function liveHunksFor(manager: ReviewManager, doc: vscode.TextDocument): Promise<LiveHunks | undefined> {
  const root = manager.root;
  if (!root || !manager.active || doc.uri.scheme !== 'file') return undefined;
  const rel = toRelative(root, doc.uri.fsPath);
  const entry = rel ? manager.getEntry(rel) : undefined;
  if (!rel || !entry || entry.status === 'deleted' || entry.diff.currentContent === undefined) return undefined;

  const saved = entry.diff.currentContent;
  if (!doc.isDirty && toLf(doc.getText()) === toLf(saved)) {
    const result = { rel, entry, hunks: entry.diff.hunks.map((h) => ({ ...h })) };
    lastGood.set(doc, result);
    mismatchSince.delete(doc);
    return result;
  }
  // A clean buffer that differs from the model: the file was just written (by a fallback Reject or by
  // an agent) and the editor has not reloaded it yet. Keep the previous buttons for a moment instead
  // of dropping them and bringing them back (the editor would jump).
  if (doc.isDirty) {
    mismatchSince.delete(doc);
  } else {
    const prev = lastGood.get(doc);
    if (prev) {
      const since = mismatchSince.get(doc) ?? Date.now();
      mismatchSince.set(doc, since);
      if (Date.now() - since < CATCH_UP_MS) return prev;
    }
  }
  if (entry.status !== 'modified') return undefined;

  const baselineText = await manager.getBaselineText(rel);
  const hit = cache.get(doc);
  if (hit && hit.version === doc.version && hit.entry === entry && hit.baselineText === baselineText) return hit.result;
  const located = locateAgentHunks(rel, entry.diff.hunks, baselineText, saved, doc.getText());
  const result = located && { rel, entry, hunks: located };
  cache.set(doc, { version: doc.version, entry, baselineText, result });
  if (result) lastGood.set(doc, result);
  return result;
}
