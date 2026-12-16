import * as vscode from 'vscode';
import { OpResult } from '../types/changed-file';
import { toAbsolute } from '../utils/path-utils';
import { Services } from './services';

/**
 * Runs a destructive operation, and when it reports a conflict explains it and asks the user how
 * to proceed. Nothing is overwritten unless the user explicitly picks "<verb> Anyway".
 * Returns true if the operation was eventually applied.
 */
export async function runWithConflictPrompt(
  s: Services,
  relPath: string,
  verb: string,
  run: (force: boolean) => Promise<OpResult>,
): Promise<boolean> {
  let result = await run(false);
  for (let attempts = 0; attempts < 3; attempts++) {
    if (result.ok) return true;
    if (result.kind === 'not-found') return false;
    if (result.kind === 'error') {
      s.logger.error(`${verb} failed for ${relPath}: ${result.message}`);
      void vscode.window.showErrorMessage(`Redzone: ${verb.toLowerCase()} failed — ${result.message}`);
      return false;
    }

    s.logger.warn(`Conflict (${result.reason}) while trying to ${verb.toLowerCase()} ${relPath}`);
    if (result.reason === 'unsaved-editor') {
      const choice = await vscode.window.showWarningMessage(
        `"${relPath}" has unsaved changes in an editor.`,
        { modal: true, detail: 'Save the file to continue, or cancel and nothing will be changed.' },
        'Save and Continue',
      );
      if (choice !== 'Save and Continue') return false;
      const abs = toAbsolute(s.manager.root!, relPath);
      const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === abs);
      await doc?.save();
      s.manager.notifyPathEvent(abs);
      await s.manager.flush();
      result = await run(false);
      continue;
    }

    if (result.reason === 'patch-ambiguous' || result.reason === 'patch-not-found' || result.reason === 'hunk-not-found') {
      const choice = await vscode.window.showWarningMessage(
        `Could not ${verb.toLowerCase()} safely: ${result.message}`,
        'Open Diff',
      );
      if (choice === 'Open Diff') await s.diffs.open(relPath);
      return false;
    }

    // changed-since-inspected
    const choice = await vscode.window.showWarningMessage(
      result.message,
      {
        modal: true,
        detail:
          'The file was modified after you last saw it, so it was left untouched. ' +
          `The review list has been refreshed. "${verb} Anyway" will overwrite the current contents.`,
      },
      'Review Diff',
      `${verb} Anyway`,
    );
    if (choice === 'Review Diff') {
      await s.diffs.open(relPath);
      return false;
    }
    if (choice !== `${verb} Anyway`) return false;
    result = await run(true);
  }
  return false;
}
