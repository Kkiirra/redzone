import * as vscode from 'vscode';
import { pruneEventLog } from '../agent/event-tail';
import { withStartupProgress } from '../ui/startup-progress';
import { ensureHooks } from './claude-hooks-commands';
import { Services } from './services';

export async function startSession(s: Services, opts: { silent?: boolean } = {}): Promise<void> {
  if (s.manager.active || s.manager.session.isStarting) {
    if (!opts.silent) void vscode.window.showInformationMessage('A Redzone session is already running.');
    return;
  }
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    void vscode.window.showErrorMessage('Redzone: open a folder or workspace first.');
    return;
  }
  let folder = folders[0];
  if (folders.length > 1 && !opts.silent) {
    const pick = await vscode.window.showQuickPick(
      folders.map((f) => ({ label: f.name, description: f.uri.fsPath, folder: f })),
      { placeHolder: 'Select the workspace folder to review' },
    );
    if (!pick) return;
    folder = pick.folder;
  }
  if (folder.uri.scheme !== 'file') {
    void vscode.window.showErrorMessage('Redzone: only local folders are supported.');
    return;
  }

  s.problems.clear('session');
  const freed = pruneEventLog();
  if (freed > 0) s.logger.info(`Pruned ${freed} bytes of old agent events.`);

  // Watch first so edits made while the baseline is being captured are not lost.
  s.watcher.start(folder.uri.fsPath, (p) => s.manager.notifyPathEvent(p));
  try {
    const result = await withStartupProgress(() => s.manager.startSession(folder.uri.fsPath));
    void ensureHooks(s);
    // Deliberately no focus change: the user is usually typing to an agent in the terminal.
    vscode.window.setStatusBarMessage(`$(diff) Redzone: watching ${result.captured} files`, 5000);
  } catch (e) {
    s.watcher.stop();
    const msg = e instanceof Error ? e.message : String(e);
    s.problems.set({
      id: 'session',
      title: 'The review session could not start',
      detail: `${msg}\n\nNothing is being tracked. Click to try again.`,
      fix: { label: 'Retry', command: 'redzone.startSession' },
    });
    void vscode.window.showErrorMessage(`Redzone: could not start session — ${msg}`);
  }
}
