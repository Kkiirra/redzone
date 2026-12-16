import * as vscode from 'vscode';

/**
 * Watches the git repository of the workspace: `onBranchChange` when a branch is checked out (.git/HEAD is
 * written) and `onHeadLog` when HEAD's reflog grows (every commit, checkout, pull, … appends a line).
 */
export class GitWatcher implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor(handlers: { onBranchChange: () => void; onHeadLog: () => void }) {
    const watch = (glob: string, handler: () => void) => {
      const watcher = vscode.workspace.createFileSystemWatcher(glob);
      this.subscriptions.push(watcher, watcher.onDidChange(handler), watcher.onDidCreate(handler));
    };
    watch('**/.git/HEAD', handlers.onBranchChange);
    watch('**/.git/logs/HEAD', handlers.onHeadLog);
  }

  dispose(): void {
    this.subscriptions.forEach((d) => d.dispose());
  }
}
