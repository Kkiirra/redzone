import * as vscode from 'vscode';
import { CHANGES_VIEW_ID } from './view-ids';

/**
 * Runs the session start-up (taking the baseline snapshot) while showing that something is happening: a progress
 * bar on the view, a "taking a snapshot" text in place of the Start button (package.json viewsWelcome, driven by
 * the `redzone.sessionStarting` context key) and a spinner in the status bar.
 */
export async function withStartupProgress<T>(task: () => Promise<T>): Promise<T> {
  void vscode.commands.executeCommand('setContext', 'redzone.sessionStarting', true);
  try {
    return await vscode.window.withProgress({ location: { viewId: CHANGES_VIEW_ID } }, () =>
      vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Redzone: snapshotting workspace…' }, task),
    );
  } finally {
    void vscode.commands.executeCommand('setContext', 'redzone.sessionStarting', false);
  }
}
