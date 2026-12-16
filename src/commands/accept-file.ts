import * as vscode from 'vscode';
import { afterReview, captureActive } from './review-flow';
import { Services } from './services';
import { resolveFileTargets } from './targets';

/** Keep one file, a multi-selection, or every pending file under a folder node. Never touches disk. */
export async function acceptFile(s: Services, arg?: unknown, selection?: unknown): Promise<void> {
  const paths = await resolveFileTargets(s, arg, selection, 'Select a file to keep');
  if (paths.length === 0) return;
  const active = captureActive(s);
  if (paths.length === 1) {
    const r = await s.manager.acceptFile(paths[0]);
    if (!r.ok && r.kind !== 'not-found') void vscode.window.showErrorMessage(`Redzone: ${r.message}`);
  } else {
    const { accepted, failed } = await s.manager.acceptAll(paths);
    if (failed.length) void vscode.window.showErrorMessage(`Redzone: ${failed.length} file(s) could not be kept.`);
    else vscode.window.setStatusBarMessage(`Redzone: kept ${accepted} files`, 3000);
  }
  await afterReview(s, paths, active);
}
