import * as vscode from 'vscode';
import type { VersionNode } from '../providers/review-tree-provider';
import { formatTimeOrDate } from '../utils/time';
import { Services } from './services';

/** Put a kept version of a reviewed file back on disk (after asking). */
export async function restoreVersion(s: Services, node: VersionNode): Promise<void> {
  const { path, version } = node;
  if (!version.key) return;
  const choice = await vscode.window.showWarningMessage(
    `Restore "${path}" to the version of ${formatTimeOrDate(version.at)}?`,
    { modal: true, detail: 'The file on disk is replaced by that version.' },
    'Restore',
  );
  if (choice !== 'Restore') return;
  const result = await s.manager.restoreVersion(path, version.key);
  if (result.ok) vscode.window.setStatusBarMessage(`$(history) Redzone: restored ${path}`, 4000);
  else void vscode.window.showErrorMessage(`Redzone: could not restore ${path} — ${result.message}`);
}
