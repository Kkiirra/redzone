import * as vscode from 'vscode';
import { Services } from './services';

export async function acceptAll(s: Services): Promise<void> {
  const { accepted, failed } = await s.manager.acceptAll();
  if (failed.length) {
    void vscode.window.showErrorMessage(
      `Redzone: kept ${accepted}, but ${failed.length} failed: ${failed.map((f) => f.path).join(', ')}`,
    );
  } else if (accepted > 0) {
    vscode.window.setStatusBarMessage(`Redzone: kept ${accepted} file${accepted === 1 ? '' : 's'}`, 4000);
  }
}
