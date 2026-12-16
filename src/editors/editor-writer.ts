import * as vscode from 'vscode';
import { hashText, readTextFile, writeTextFile } from '../utils/file-utils';
import { toLf } from '../utils/lines';
import { hasMixedEol, minimalEdit } from '../utils/text-edit';

/**
 * Write `newText` into an open, unmodified document through the editor instead of the file system:
 * the text changes at once (no waiting for VS Code to notice an external write and reload), the edit
 * is one undo step, and the file is saved right after. Returns false, having changed nothing, in every
 * case where an exact result cannot be guaranteed (then the caller writes the file itself):
 *   - the file is not open, or has unsaved edits, or its text is not what the caller based `newText` on;
 *   - mixed line endings, a BOM, or a non-UTF-8 encoding with non-ASCII text (VS Code would rewrite them).
 * If a save participant (format on save, trim whitespace, ...) altered the result, the exact text is
 * written afterwards, so the outcome is always byte-for-byte `newText`.
 */
export async function writeViaEditor(abs: string, oldText: string, newText: string): Promise<boolean> {
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && d.uri.fsPath === abs);
  if (!doc || doc.isDirty || doc.isClosed) return false;
  if (oldText.startsWith('﻿') || newText.startsWith('﻿')) return false;
  if (hasMixedEol(oldText) || hasMixedEol(newText)) return false;
  if (toLf(doc.getText()) !== toLf(oldText)) return false;
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7f]/.test(newText + oldText)) {
    const enc = vscode.workspace.getConfiguration('files', doc.uri).get<string>('encoding', 'utf8');
    if (enc !== 'utf8') return false;
  }

  const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
  const current = doc.getText();
  const target = toLf(newText).replace(/\n/g, eol);
  const edit = minimalEdit(current, target);
  const we = new vscode.WorkspaceEdit();
  we.replace(doc.uri, new vscode.Range(doc.positionAt(edit.start), doc.positionAt(edit.end)), edit.text);
  if (!(await vscode.workspace.applyEdit(we))) return false;

  if (!(await doc.save())) {
    // could not save: put the buffer back exactly as it was, and let the caller write the file
    const undo = new vscode.WorkspaceEdit();
    undo.replace(doc.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), current);
    await vscode.workspace.applyEdit(undo);
    await doc.save();
    return false;
  }
  // save participants may have changed the text: guarantee the exact bytes
  const disk = await readTextFile(abs, Number.MAX_SAFE_INTEGER);
  if (disk.kind !== 'ok' || disk.hash !== hashText(newText)) await writeTextFile(abs, newText);
  return true;
}
