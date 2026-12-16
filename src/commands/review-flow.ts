import * as vscode from 'vscode';
import { liveHunksFor } from '../editors/live-hunks';
import { readConfig } from '../vscode-config';
import { Services } from './services';
import { activeReviewPath, relForUri } from './targets';

/** The file in view before a review action, so `afterReview` can tell whether to move on. */
export interface ActiveBefore {
  rel: string | undefined;
  /** The file was shown as its review diff (then DiffEditorManager moves on when it closes). */
  inDiff: boolean;
}

export function captureActive(s: Services): ActiveBefore {
  const rel = activeReviewPath(s);
  return { rel, inDiff: !!rel && s.diffs.isActiveReviewDiff(rel) };
}

/** Cursor-like flow: once the file you were looking at is fully resolved, move on to the next pending file. */
export async function afterReview(s: Services, reviewed: readonly string[], before: ActiveBefore): Promise<void> {
  const activeBefore = before.rel;
  // with the review view off, a manually opened diff moves on by itself when it closes (DiffEditorManager);
  // in 'always' mode the view stays open
  const diffMovesOn = before.inDiff && readConfig().diffView !== 'always';
  if (!activeBefore || diffMovesOn || !reviewed.includes(activeBefore) || s.manager.getEntry(activeBefore)) return;
  if (!readConfig().openNextAfterReview) return;
  const next = s.manager.nextPending(activeBefore);
  if (next) await s.diffs.openAt(next, 1);
  else vscode.window.setStatusBarMessage('$(check-all) Redzone: all changes reviewed', 4000);
}

/** 1-based line of a hunk in the editor showing `rel`, to continue from after it is resolved. */
export async function hunkLine(s: Services, rel: string, hunkId: string): Promise<number | undefined> {
  const ed = vscode.window.activeTextEditor;
  if (!ed || !readConfig().jumpToNextHunk || relForUri(s, ed.document.uri) !== rel) return undefined;
  const live = await liveHunksFor(s.manager, ed.document);
  return live?.hunks.find((h) => h.id === hunkId)?.newStart;
}

/** After Keep / Undo of the hunk that started at `line`: put the cursor on the next remaining hunk of the file. */
export async function jumpToNextHunk(s: Services, rel: string, line: number | undefined): Promise<void> {
  const ed = vscode.window.activeTextEditor;
  if (line === undefined || !ed || relForUri(s, ed.document.uri) !== rel) return;
  const hunks = (await liveHunksFor(s.manager, ed.document))?.hunks ?? [];
  const target = hunks.find((h) => h.newStart >= line) ?? hunks[0];
  if (target) reveal(ed, target.newStart - 1);
}

/** Open the next (or previous) pending file. Bound to the status bar item. */
export async function reviewNext(s: Services, direction: 1 | -1 = 1): Promise<void> {
  const current = activeReviewPath(s);
  const next = s.manager.nextPending(current, direction);
  if (!next) {
    vscode.window.setStatusBarMessage('Redzone: nothing pending', 3000);
    return;
  }
  await s.diffs.openAt(next, direction);
}

/** Jump to the next / previous hunk; past the last hunk, continue in the next pending file. */
export async function gotoChange(s: Services, direction: 1 | -1): Promise<void> {
  const ed = vscode.window.activeTextEditor;
  const rel = ed ? relForUri(s, ed.document.uri) : undefined;
  const entry = rel ? s.manager.getEntry(rel) : undefined;
  const live = ed && entry && ed.document.uri.scheme === 'file' ? await liveHunksFor(s.manager, ed.document) : undefined;
  if (ed && live) {
    const line = ed.selection.active.line + 1;
    const { hunks } = live;
    const target = direction === 1 ? hunks.find((h) => h.newStart > line) : [...hunks].reverse().find((h) => h.newStart < line);
    if (target) {
      reveal(ed, target.newStart - 1);
      return;
    }
  }
  const next = s.manager.nextPending(entry ? rel : undefined, direction);
  if (!next) {
    vscode.window.setStatusBarMessage('Redzone: nothing pending', 3000);
    return;
  }
  await s.diffs.openAt(next, direction);
}

function reveal(ed: vscode.TextEditor, line: number): void {
  const l = Math.max(0, Math.min(line, ed.document.lineCount - 1));
  const pos = new vscode.Position(l, 0);
  ed.selection = new vscode.Selection(pos, pos);
  ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}
