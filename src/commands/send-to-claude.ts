import * as vscode from 'vscode';
import { liveHunksFor } from '../editors/live-hunks';
import { toAbsolute } from '../utils/path-utils';
import { Services } from './services';
import { relForUri, resolveFileTargets, resolveHunkTarget } from './targets';

/**
 * Sending code to the Claude Code chat. Redzone has no API of its own for that: it drives the commands of
 * the Claude Code extension (they are not a documented API, so a failure is only reported).
 *  - `insertAtMention` @-mentions the selection of the active editor (file + lines);
 *  - `addToChat` @-mentions files and folders given as URIs.
 */
export const CLAUDE_EXTENSION_ID = 'anthropic.claude-code';
const INSERT_MENTION = 'claude-vscode.insertAtMention';
const ADD_TO_CHAT = 'claude-vscode.addToChat';

export function claudeInstalled(): boolean {
  return !!vscode.extensions.getExtension(CLAUDE_EXTENSION_ID);
}

/** Runs a Claude Code command; false (after a warning) when that was not possible. */
async function run(s: Services, id: string, ...args: unknown[]): Promise<boolean> {
  if (!claudeInstalled() || !(await vscode.commands.getCommands(true)).includes(id)) {
    s.logger.warn(`send to Claude: command ${id} not found`);
    void vscode.window.showWarningMessage('Redzone: the Claude Code extension (or its command to add to the chat) was not found.');
    return false;
  }
  try {
    await vscode.commands.executeCommand(id, ...args);
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    s.logger.error(`send to Claude: ${id} failed: ${msg}`);
    void vscode.window.showWarningMessage(`Redzone: Claude Code did not accept it (${msg}).`);
    return false;
  }
}

/** @-mention the selection of the active editor in the Claude Code chat. */
const mentionActiveSelection = (s: Services) => run(s, INSERT_MENTION, 'fromEditor');

/** The selected text of the active editor, as `@file#a-b`. */
export async function sendSelection(s: Services): Promise<void> {
  const ed = vscode.window.activeTextEditor;
  if (!ed || ed.selection.isEmpty) {
    void vscode.window.showInformationMessage('Redzone: select some code first.');
    return;
  }
  await mentionActiveSelection(s);
}

/** One pending change, as `@file#a-b`: its lines are selected in the editor first, which is how Claude Code takes a range. */
export async function sendHunk(s: Services, arg?: unknown): Promise<void> {
  const t = await resolveHunkTarget(s, arg, 'send');
  const root = s.manager.root;
  const entry = t && s.manager.getEntry(t.path);
  if (!t || !root || !entry) return;
  if (entry.status === 'deleted') return; // no button for it; nothing to point the chat at
  const abs = toAbsolute(root, t.path);
  const sameFile = (e: vscode.TextEditor | undefined): e is vscode.TextEditor =>
    !!e && e.document.uri.scheme === 'file' && e.document.uri.fsPath === abs;

  await s.diffs.open(t.path, false, { allowUnchanged: true });
  let ed = vscode.window.activeTextEditor;
  if (!sameFile(ed)) ed = await vscode.window.showTextDocument(vscode.Uri.file(abs), { preview: false });

  // where the change is in the text as it is now (the buffer may hold unsaved typing)
  const live = await liveHunksFor(s.manager, ed.document);
  const hunk = live?.hunks.find((h) => h.id === t.hunkId) ?? entry.diff.hunks.find((h) => h.id === t.hunkId);
  if (!hunk) return;
  const last = ed.document.lineCount - 1;
  const first = Math.max(0, Math.min(hunk.newStart - 1, last));
  const end = Math.max(first, Math.min(hunk.newStart - 1 + Math.max(hunk.newLines, 1) - 1, last));
  ed.selection = new vscode.Selection(first, 0, end, ed.document.lineAt(end).text.length);
  ed.revealRange(ed.selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  await mentionActiveSelection(s);
}

/** The file of the active editor (either side of a review diff); undefined if there is none or it was deleted. */
function activeFileUri(s: Services): vscode.Uri | undefined {
  const uri = vscode.window.activeTextEditor?.document.uri;
  if (!uri) return undefined;
  const rel = relForUri(s, uri);
  if (rel && s.manager.getEntry(rel)?.status === 'deleted') return undefined;
  if (rel && s.manager.root) return vscode.Uri.file(toAbsolute(s.manager.root, rel)); // also from the snapshot side of a diff
  return uri.scheme === 'file' ? uri : undefined;
}

/** Whole files as `@file`: the file of an editor or tab (a URI), or the files picked in the Redzone tree. */
export async function sendFile(s: Services, arg?: unknown, selection?: unknown): Promise<void> {
  // from the editor menu or a tab: the file itself, reviewed or not
  if (arg instanceof vscode.Uri) {
    if (arg.scheme === 'file') await sendUris(s, [arg]);
    return;
  }
  // no target given (a hotkey or the palette): the file of the active editor, reviewed or not
  if (arg === undefined && !selection) {
    const file = activeFileUri(s);
    if (file) await sendUris(s, [file]);
    else void vscode.window.showInformationMessage('Redzone: open a file first.');
    return;
  }
  const root = s.manager.root;
  if (!root) return;
  const paths = (await resolveFileTargets(s, arg, selection, 'Select a file to send to Claude')).filter(
    (p) => s.manager.getEntry(p)?.status !== 'deleted',
  );
  if (paths.length === 0) return;
  await sendUris(s, paths.map((p) => vscode.Uri.file(toAbsolute(root, p))));
}

/** Files and folders as @-mentions (the same thing as "Add to Chat" in Claude Code's Explorer menu). */
export async function sendUris(s: Services, uris: vscode.Uri[]): Promise<boolean> {
  return uris.length > 0 && (await run(s, ADD_TO_CHAT, uris[0], uris));
}
