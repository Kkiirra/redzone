import * as vscode from 'vscode';
import { Services } from './services';

export async function rejectAll(s: Services): Promise<void> {
  await rejectMany(s, undefined);
}

/**
 * Undo several files (all pending files when `paths` is undefined) after one confirmation.
 * Files that changed since they were reviewed are skipped and the user decides about them once.
 */
export async function rejectMany(s: Services, paths: readonly string[] | undefined): Promise<void> {
  const count = paths ? paths.length : s.manager.info().pending;
  if (count === 0) return;
  const confirm = await vscode.window.showWarningMessage(
    paths ? `Undo ${count} selected change${count === 1 ? '' : 's'}?` : `Undo all ${count} pending change${count === 1 ? '' : 's'}?`,
    { modal: true, detail: 'Modified and deleted files are restored from the snapshot; newly created files are deleted.' },
    'Undo',
  );
  if (confirm !== 'Undo') return;

  const result = await s.manager.rejectAll(false, paths);
  let rejected = result.rejected;

  if (result.conflicts.length) {
    const list = result.conflicts.map((c) => c.path);
    const shown = list.slice(0, 8).join('\n') + (list.length > 8 ? `\n… and ${list.length - 8} more` : '');
    const choice = await vscode.window.showWarningMessage(
      `${list.length} file${list.length === 1 ? ' was' : 's were'} modified after the last review or ${list.length === 1 ? 'has' : 'have'} unsaved edits. They were left untouched.`,
      { modal: true, detail: shown },
      'Overwrite Them',
      'Keep Them',
    );
    if (choice === 'Overwrite Them') {
      const forced = await s.manager.rejectAll(true, list);
      rejected += forced.rejected;
      result.errors.push(...forced.errors);
    }
  }
  if (result.errors.length) {
    void vscode.window.showErrorMessage(
      `Redzone: ${result.errors.length} file(s) could not be undone: ${result.errors.map((e) => `${e.path} (${(e.result as { message: string }).message})`).join('; ')}`,
    );
  } else {
    vscode.window.setStatusBarMessage(`Redzone: undid ${rejected} file${rejected === 1 ? '' : 's'}`, 4000);
  }
}
