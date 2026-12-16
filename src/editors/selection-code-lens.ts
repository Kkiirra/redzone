import * as vscode from 'vscode';
import { claudeInstalled } from '../commands/send-to-claude';
import { ReviewManager } from '../core/review-manager';
import { formatMention, selectionLines, worthSending } from '../utils/mention';
import { readConfig } from '../vscode-config';
import { liveHunksFor } from './live-hunks';

/** How long the selection must stay unchanged before the button appears. */
export const SETTLE_MS = 300;

/**
 * A "Send to Claude" row above the first selected line, like Cursor's "Add to Chat" popup. VS Code has no
 * floating widget for extensions; a CodeLens is the closest thing. It inserts a line, so it only appears
 * once the selection has settled (not while the mouse is still dragging), and goes away as soon as the
 * selection changes again.
 *
 * Not shown over a pending change: that change has its own row (Keep | Undo | Send) right below it.
 */
export class SelectionCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;
  private readonly subs: vscode.Disposable[] = [];
  private timer?: NodeJS.Timeout;
  private settled = false;

  constructor(
    private readonly manager: ReviewManager,
    private readonly delayMs = SETTLE_MS,
  ) {
    this.subs.push(
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (e.textEditor === vscode.window.activeTextEditor) this.restart();
      }),
      vscode.window.onDidChangeActiveTextEditor(() => this.restart()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('redzone.selectionButton')) this.emitter.fire();
      }),
    );
  }

  private restart(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const wasShown = this.settled;
    this.settled = false;
    if (wasShown) this.emitter.fire(); // take the row away at once
    const ed = vscode.window.activeTextEditor;
    if (!ed || !worthSending(ed.document.getText(ed.selection))) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.settled = true;
      this.emitter.fire();
    }, this.delayMs);
  }

  async provideCodeLenses(doc: vscode.TextDocument): Promise<vscode.CodeLens[]> {
    const ed = vscode.window.activeTextEditor;
    if (!this.settled || !ed || ed.document !== doc || !worthSending(doc.getText(ed.selection))) return [];
    if (!readConfig().selectionButton || !claudeInstalled()) return [];
    const lines = selectionLines(ed.selection.start, ed.selection.end);
    const live = await liveHunksFor(this.manager, doc);
    // a change is a block of lines (a pure deletion still owns the line below it)
    if (live?.hunks.some((h) => lines.start <= h.newStart + Math.max(h.newLines, 1) - 1 && lines.end >= h.newStart)) return [];
    if (!this.settled || vscode.window.activeTextEditor !== ed || ed.selection.isEmpty) return []; // changed while waiting
    const mention = formatMention(vscode.workspace.asRelativePath(doc.uri, false), lines);
    const line = ed.selection.start.line;
    return [
      new vscode.CodeLens(new vscode.Range(line, 0, line, 0), {
        title: readConfig().codeLensStyle === 'color' ? '🔵 Send to Claude' : '$(send) Send to Claude',
        tooltip: mention ? `Put ${mention} into the Claude Code chat` : 'Put the selection into the Claude Code chat',
        command: 'redzone.sendSelection',
      }),
    ];
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.subs.forEach((d) => d.dispose());
    this.emitter.dispose();
  }
}
