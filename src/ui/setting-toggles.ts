import * as vscode from 'vscode';
import { ReviewConfig } from '../types/review-session';
import { readConfig } from '../vscode-config';
import { ContextKeys } from './context-keys';

/**
 * Boolean settings with an "…: On / …: Off" entry in the view menu: the context key that picks the entry
 * (package.json `when`) and the name used in the confirmation message.
 */
const TOGGLES = {
  autoStartSession: { key: 'redzone.autoStart', label: 'auto-start' },
  openNextAfterReview: { key: 'redzone.openNext', label: 'open next file after review' },
  jumpToNextHunk: { key: 'redzone.jumpToNextHunk', label: 'jump to next change after Keep / Undo' },
  expandFiles: { key: 'redzone.expandFiles', label: 'expand files' },
  keepOnCommit: { key: 'redzone.keepOnCommit', label: 'keep on commit' },
  respectGitignore: { key: 'redzone.respectGitignore', label: 'skip git-ignored files (from the next session)' },
  selectionButton: { key: 'redzone.selectionButton', label: 'Send to Claude button over a selection' },
} as const satisfies Partial<Record<keyof ReviewConfig, { key: string; label: string }>>;

export type ToggleSetting = keyof typeof TOGGLES;

/**
 * Keeps the context keys in step with the settings, whoever changes them (the menu, the Settings UI,
 * settings.json), so the menu shows the entry that matches the current value. (A `toggled` checkmark is not
 * drawn in the view's "..." menu, so the state is spelled out in the entry's title instead.)
 */
export class SettingToggles implements vscode.Disposable {
  private readonly keys = new ContextKeys();
  private readonly subscription: vscode.Disposable;

  constructor() {
    this.sync();
    this.subscription = vscode.workspace.onDidChangeConfiguration((e) => {
      if (Object.keys(TOGGLES).some((name) => e.affectsConfiguration(`redzone.${name}`))) this.sync();
    });
  }

  private sync(): void {
    const config = readConfig();
    for (const [name, { key }] of Object.entries(TOGGLES)) this.keys.set(key, config[name as ToggleSetting]);
  }

  dispose(): void {
    this.subscription.dispose();
  }
}

/**
 * Flips a toggle setting. The value is written where it is currently set (folder, then workspace, then
 * user), so a project-level override cannot silently shadow the choice; with no override it goes to user settings.
 */
export async function toggleSetting(name: ToggleSetting): Promise<void> {
  const config = vscode.workspace.getConfiguration('redzone');
  const info = config.inspect<boolean>(name);
  let target = vscode.ConfigurationTarget.Global;
  if (info?.workspaceFolderValue !== undefined) target = vscode.ConfigurationTarget.WorkspaceFolder;
  else if (info?.workspaceValue !== undefined) target = vscode.ConfigurationTarget.Workspace;
  const value = !readConfig()[name];
  await config.update(name, value, target);
  vscode.window.setStatusBarMessage(`Redzone: ${TOGGLES[name].label} ${value ? 'on' : 'off'}`, 3000);
}
