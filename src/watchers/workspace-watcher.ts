import * as vscode from 'vscode';

/**
 * Thin adapter around vscode.workspace.createFileSystemWatcher. It only forwards raw paths;
 * debouncing, de-duplication and verifying the real file state is done by the ReviewManager,
 * because one logical change can produce any number of events in any order.
 */
export class WorkspaceWatcher implements vscode.Disposable {
  private watcher?: vscode.FileSystemWatcher;
  private subs: vscode.Disposable[] = [];

  start(root: string, onEvent: (absPath: string) => void): void {
    this.stop();
    const pattern = new vscode.RelativePattern(vscode.Uri.file(root), '**/*');
    const w = vscode.workspace.createFileSystemWatcher(pattern, false, false, false);
    this.subs = [
      w.onDidCreate((u) => onEvent(u.fsPath)),
      w.onDidChange((u) => onEvent(u.fsPath)),
      w.onDidDelete((u) => onEvent(u.fsPath)),
    ];
    this.watcher = w;
  }

  stop(): void {
    this.subs.forEach((s) => s.dispose());
    this.subs = [];
    this.watcher?.dispose();
    this.watcher = undefined;
  }

  dispose(): void {
    this.stop();
  }
}
