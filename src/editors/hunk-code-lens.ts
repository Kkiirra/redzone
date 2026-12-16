import * as vscode from 'vscode';
import { ReviewManager } from '../core/review-manager';
import { readConfig } from '../vscode-config';
import { BASE_SCHEME, DiffEditorManager } from './diff-editor-manager';
import { LiveHunks, liveHunksFor } from './live-hunks';

/**
 * "Keep | Undo" actions below every pending hunk of an open file.
 */
export class HunkCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;
  private readonly unsub: () => void;

  private timer?: NodeJS.Timeout;

  constructor(
    private readonly manager: ReviewManager,
  ) {
    // VS Code itself waits >= 250 ms before re-asking for lenses, so any extra delay here only makes
    // the buttons lag behind a click. Just merge the emits of one tick.
    this.unsub = manager.onDidChange(() => this.refresh());
  }

  private refresh(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.emitter.fire();
    }, 0);
  }

  async provideCodeLenses(doc: vscode.TextDocument): Promise<vscode.CodeLens[]> {
    if (!this.manager.active || this.manager.info().pending === 0) return [];
    const live = doc.uri.scheme === BASE_SCHEME ? this.deletedFile(doc) : await liveHunksFor(this.manager, doc);
    if (!live) return [];
    const { rel, entry, hunks } = live;

    const colored = readConfig().codeLensStyle === 'color';
    const lenses: vscode.CodeLens[] = [];
    const wholeFile = entry.status !== 'modified';
    // A new or deleted file is one block down to the empty last line: its row goes on the last line.
    hunks.forEach((h, i) => {
      const line = wholeFile ? Math.max(0, doc.lineCount - 1) : buttonLine(h, doc.lineCount);
      const range = new vscode.Range(line, 0, line, 0);
      const label = wholeFile ? wholeFileLabel(entry) : `Change ${i + 1}/${hunks.length} (+${h.newLines} −${h.oldLines})`;
      lenses.push(
        new vscode.CodeLens(range, { title: `$(diff) ${label}`, command: 'redzone.openDiff', arguments: [{ path: rel }] }),
        new vscode.CodeLens(range, {
          title: colored ? '🟢 Keep' : '$(check) Keep',
          tooltip: 'Keep this change (Ctrl/Cmd+Alt+Y)',
          command: 'redzone.acceptHunk',
          arguments: [{ path: rel, hunkId: h.id }],
        }),
        new vscode.CodeLens(range, {
          title: colored ? '🔴 Undo' : '$(discard) Undo',
          tooltip: 'Undo this change: put the original text back (Ctrl/Cmd+Alt+N)',
          command: 'redzone.rejectHunk',
          arguments: [{ path: rel, hunkId: h.id }],
        }),
      );
      if (entry.status !== 'deleted') {
        lenses.push(
          new vscode.CodeLens(range, {
            title: colored ? '🔵 Send to Claude' : '$(send) Send to Claude',
            tooltip: 'Put this change (file and lines) into the Claude Code chat',
            command: 'redzone.sendHunk',
            arguments: [{ path: rel, hunkId: h.id }],
          }),
        );
      }
    });
    return lenses;
  }

  /** The right side of a deleted file's diff is an empty virtual document; the buttons go there. */
  private deletedFile(doc: vscode.TextDocument): LiveHunks | undefined {
    if (doc.uri.query !== 'empty') return undefined;
    const rel = DiffEditorManager.relOf(doc.uri);
    const entry = this.manager.getEntry(rel);
    return entry?.status === 'deleted' ? { rel, entry, hunks: entry.diff.hunks } : undefined;
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.unsub();
    this.emitter.dispose();
  }
}

function wholeFileLabel(entry: { status: string; additions: number; deletions: number }): string {
  return entry.status === 'added' ? `New file (+${entry.additions})` : `Deleted file (−${entry.deletions})`;
}

/**
 * Where the Keep / Undo row goes: right below the change, i.e. above the first unchanged line after it.
 * Above the change it would sit between the red (removed) and green (added) part of an edited line and
 * split it in two. A pure deletion has no line of its own: VS Code draws the removed lines above the
 * next line and the row follows them. A change at the very end of the file has nothing below it, so its
 * row stays above it.
 */
function buttonLine(h: { newStart: number; newLines: number }, lineCount: number): number {
  const first = Math.max(0, Math.min(h.newStart - 1, lineCount - 1));
  if (h.newLines === 0) return first;
  const after = h.newStart - 1 + h.newLines;
  return after < lineCount ? after : first;
}
