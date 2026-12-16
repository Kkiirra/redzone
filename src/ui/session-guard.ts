import * as vscode from 'vscode';
import { ReviewManager } from '../core/review-manager';
import { WorkspaceWatcher } from '../watchers/workspace-watcher';
import { readConfig } from '../vscode-config';

/** Ends the session when its reason disappears: the extension gets disabled, or the folder is removed. */
export class SessionGuard implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[];

  constructor(
    private readonly manager: ReviewManager,
    private readonly watcher: WorkspaceWatcher,
    /** Called after any change to our settings, so views can pick them up. */
    private readonly onSettingsChanged: () => void,
  ) {
    this.subscriptions = [
      vscode.workspace.onDidChangeConfiguration((e) => void this.onConfiguration(e)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.onFolders()),
    ];
  }

  private async onConfiguration(e: vscode.ConfigurationChangeEvent): Promise<void> {
    if (!e.affectsConfiguration('redzone')) return;
    if (!readConfig().enabled && this.manager.active) {
      await this.endSession();
      void vscode.window.showInformationMessage('Redzone session ended: the extension was disabled in settings.');
    } else if (
      this.manager.active &&
      (e.affectsConfiguration('redzone.excludePatterns') || e.affectsConfiguration('redzone.maxFileSize'))
    ) {
      void vscode.window.showInformationMessage('Redzone: exclusion and size settings apply from the next review session.');
    }
    this.onSettingsChanged();
  }

  private async onFolders(): Promise<void> {
    const root = this.manager.root;
    if (!root || !this.manager.active) return;
    const stillOpen = (vscode.workspace.workspaceFolders ?? []).some((f) => f.uri.fsPath === root);
    if (stillOpen) return;
    await this.endSession();
    void vscode.window.showWarningMessage('Redzone: the reviewed workspace folder was removed, so the review session ended.');
  }

  private async endSession(): Promise<void> {
    this.watcher.stop();
    await this.manager.finishSession();
  }

  dispose(): void {
    this.subscriptions.forEach((s) => s.dispose());
  }
}
