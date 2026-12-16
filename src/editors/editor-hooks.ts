import * as vscode from 'vscode';
import { ReviewHooks } from '../types/review-session';
import { writeViaEditor } from './editor-writer';

function dirtyDocument(absPath: string): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find((d) => d.isDirty && d.uri.scheme === 'file' && d.uri.fsPath === absPath);
}

/** How the review core sees the editor: unsaved text, and writing through the editor instead of the disk. */
export const editorHooks: ReviewHooks = {
  isDirty: (absPath) => dirtyDocument(absPath) !== undefined,
  getUnsavedContent: (absPath) => dirtyDocument(absPath)?.getText(),
  writeText: writeViaEditor,
};
