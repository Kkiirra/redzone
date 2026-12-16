import * as vscode from 'vscode';

/** Sets VS Code context keys (used in `when` clauses), sending only values that actually changed. */
export class ContextKeys {
  private readonly sent = new Map<string, boolean>();

  set(key: string, value: boolean): void {
    if (this.sent.get(key) === value) return; // each call is an IPC round-trip
    this.sent.set(key, value);
    void vscode.commands.executeCommand('setContext', key, value);
  }
}
