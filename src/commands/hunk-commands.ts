import * as vscode from 'vscode';
import { runWithConflictPrompt } from './conflict-ui';
import { afterReview, captureActive, hunkLine, jumpToNextHunk } from './review-flow';
import { Services } from './services';
import { resolveHunkTarget } from './targets';

export async function acceptHunk(s: Services, arg?: unknown): Promise<void> {
  const t = await resolveHunkTarget(s, arg, 'keep');
  if (!t) return;
  const active = captureActive(s);
  const line = await hunkLine(s, t.path, t.hunkId);
  const r = await s.manager.acceptHunk(t.path, t.hunkId);
  if (r.ok) {
    await afterReview(s, [t.path], active);
    await jumpToNextHunk(s, t.path, line);
  } else if (r.kind === 'not-found') {
    return;
  } else if (r.kind === 'conflict') {
    void vscode.window.showWarningMessage(`Redzone: ${r.message}`);
    await s.diffs.open(t.path);
  } else {
    void vscode.window.showErrorMessage(`Redzone: ${r.message}`);
  }
}

export async function rejectHunk(s: Services, arg?: unknown): Promise<void> {
  const t = await resolveHunkTarget(s, arg, 'undo');
  if (!t) return;
  const active = captureActive(s);
  const line = await hunkLine(s, t.path, t.hunkId);
  if (await runWithConflictPrompt(s, t.path, 'Undo', (force) => s.manager.rejectHunk(t.path, t.hunkId, force))) {
    await afterReview(s, [t.path], active);
    await jumpToNextHunk(s, t.path, line);
  }
}
