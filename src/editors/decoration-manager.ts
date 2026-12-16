import * as vscode from 'vscode';
import { ReviewManager } from '../core/review-manager';
import { DiffEditorManager } from './diff-editor-manager';
import { liveHunksFor } from './live-hunks';
import { ADDED, ADDED_FILL, REMOVED } from './review-colors';

/** Subtle green/red markers for pending hunks in normal editors (the diff editor has its own). */
export class DecorationManager implements vscode.Disposable {
  private readonly added: vscode.TextEditorDecorationType;
  private readonly removed: vscode.TextEditorDecorationType;
  private readonly subs: vscode.Disposable[] = [];
  private timer?: NodeJS.Timeout;
  /** Editors that currently carry our decorations (so they can be cleared cheaply). */
  private readonly decorated = new Set<vscode.TextEditor>();

  constructor(
    private readonly manager: ReviewManager,
    private readonly diffs: DiffEditorManager,
    extensionUri: vscode.Uri,
  ) {
    this.added = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: ADDED_FILL,
      // solid bar on the left edge: much easier to spot than a faint background alone
      border: '0 0 0 3px solid',
      borderColor: ADDED,
      overviewRulerColor: ADDED,
      overviewRulerLane: vscode.OverviewRulerLane.Left,
      gutterIconPath: vscode.Uri.joinPath(extensionUri, 'media', 'gutter-added.svg'),
      gutterIconSize: 'contain',
    });
    // A deletion has no line of its own in a normal editor: mark the spot in the gutter only (hover
    // shows the removed text). Open the file's review diff to see removed lines as real red lines.
    this.removed = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      overviewRulerColor: REMOVED,
      overviewRulerLane: vscode.OverviewRulerLane.Left,
      gutterIconPath: vscode.Uri.joinPath(extensionUri, 'media', 'gutter-removed.svg'),
      gutterIconSize: 'contain',
    });
    this.subs.push(
      { dispose: manager.onDidChange(() => this.schedule()) },
      vscode.window.onDidChangeVisibleTextEditors(() => this.schedule()),
      vscode.workspace.onDidChangeTextDocument((e) => {
        // only react to edits of visible files that we decorate or could decorate
        if (e.document.uri.scheme !== 'file' || !this.manager.active) return;
        if (vscode.window.visibleTextEditors.some((ed) => ed.document === e.document)) this.schedule();
      }),
    );
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.apply(), 120);
  }

  private async apply(): Promise<void> {
    this.timer = undefined;
    const root = this.manager.active ? this.manager.root : undefined;
    const inDiff = root ? this.diffs.openDiffModifiedUris() : new Set<string>();
    const next = new Set<vscode.TextEditor>();
    for (const editor of vscode.window.visibleTextEditors) {
      const doc = editor.document;
      if (!root || doc.uri.scheme !== 'file' || inDiff.has(doc.uri.toString())) continue;
      const live = await liveHunksFor(this.manager, doc);
      if (!live) continue;

      const addedRanges: vscode.DecorationOptions[] = [];
      const removedRanges: vscode.DecorationOptions[] = [];
      const last = Math.max(0, doc.lineCount - 1);
      for (const h of live.hunks) {
        const hover = h.originalText
          ? new vscode.MarkdownString()
              .appendMarkdown(h.newLines > 0 ? '**Original**' : '**Removed**')
              .appendCodeblock(h.originalText.replace(/\n$/, ''), doc.languageId)
          : undefined;
        if (h.newLines > 0) {
          const start = Math.min(h.newStart - 1, last);
          const end = Math.min(h.newStart - 1 + h.newLines - 1, last);
          addedRanges.push({ range: new vscode.Range(start, 0, end, 0), hoverMessage: hover });
        } else if (h.oldLines > 0) {
          const line = Math.min(h.newStart - 1, last);
          removedRanges.push({ range: new vscode.Range(line, 0, line, 0), hoverMessage: hover });
        }
      }
      editor.setDecorations(this.added, addedRanges);
      editor.setDecorations(this.removed, removedRanges);
      next.add(editor);
    }
    // clear editors that no longer qualify (resolved, edited, now shown in a diff, ...)
    for (const editor of this.decorated) {
      if (!next.has(editor)) {
        editor.setDecorations(this.added, []);
        editor.setDecorations(this.removed, []);
      }
    }
    this.decorated.clear();
    next.forEach((e) => this.decorated.add(e));
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.subs.forEach((s) => s.dispose());
    this.added.dispose();
    this.removed.dispose();
  }
}
