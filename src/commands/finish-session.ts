import * as vscode from 'vscode';
import { Services } from './services';

export async function finishSession(s: Services): Promise<void> {
  if (!s.manager.active) return;
  const pending = s.manager.info().pending;
  if (pending > 0) {
    const choice = await vscode.window.showWarningMessage(
      `${pending} file${pending === 1 ? ' is' : 's are'} still pending review.`,
      { modal: true, detail: 'Finishing keeps all files exactly as they are on disk (nothing is kept, undone or reverted); the snapshots are discarded.' },
      'Finish Session',
    );
    if (choice !== 'Finish Session') return;
  }
  s.watcher.stop();
  await s.manager.finishSession();
}

export async function resetSession(s: Services): Promise<void> {
  if (!s.manager.active) return;
  const choice = await vscode.window.showWarningMessage(
    'Reset the review session?',
    { modal: true, detail: 'The files currently on disk become the new baseline and all pending/reviewed entries are cleared. No file is modified.' },
    'Reset',
  );
  if (choice === 'Reset') await s.manager.resetSession();
}
