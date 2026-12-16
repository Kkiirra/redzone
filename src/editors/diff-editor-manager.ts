import * as path from 'path';
import * as vscode from 'vscode';
import { ReviewManager } from '../core/review-manager';
import { liveBaseline } from '../diff/fold';
import { toAbsolute, toRelative } from '../utils/path-utils';
import { readConfig } from '../vscode-config';
import { ReviewDiffSettings } from './review-diff-settings';

export const BASE_SCHEME = 'redzone';

/**
 * Serves baseline snapshots as virtual documents and opens native side-by-side diffs:
 *   left  = snapshot (never Git)         right = the real file on disk (editable)
 */
export class DiffEditorManager implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  private readonly opened = new Set<string>();
  private readonly liveTimers = new Map<string, NodeJS.Timeout>();
  /** Text last served for each original document, to avoid pointless re-diffs. */
  private readonly served = new Map<string, string>();
  private readonly subs: vscode.Disposable[] = [];
  private readonly unsub: () => void;

  readonly settings: ReviewDiffSettings;

  constructor(
    private readonly manager: ReviewManager,
    state: vscode.Memento,
  ) {
    this.settings = new ReviewDiffSettings(state, () => this.manager.active && readConfig().diffView === 'always');
    this.subs.push(vscode.workspace.registerTextDocumentContentProvider(BASE_SCHEME, this));
    this.unsub = manager.onDidChange((e) => this.onModelChange(e.paths, !!e.session));
    this.subs.push(
      vscode.workspace.onDidChangeTextDocument((e) => {
        const root = this.manager.root;
        if (!root || e.document.uri.scheme !== 'file' || e.contentChanges.length === 0) return;
        const rel = toRelative(root, e.document.uri.fsPath);
        if (!rel || !this.opened.has(rel)) return;
        // refresh the left side shortly after you stop typing (not on every keystroke)
        clearTimeout(this.liveTimers.get(rel));
        this.liveTimers.set(
          rel,
          setTimeout(() => void this.refreshOriginal(rel), 150),
        );
      }),
    );
  }

  static originalUri(rel: string): vscode.Uri {
    return vscode.Uri.from({ scheme: BASE_SCHEME, path: `/${rel}`, query: 'original' });
  }
  static emptyUri(rel: string): vscode.Uri {
    return vscode.Uri.from({ scheme: BASE_SCHEME, path: `/${rel}`, query: 'empty' });
  }
  /** Workspace-relative path for a redzone:// URI. */
  static relOf(uri: vscode.Uri): string {
    return uri.path.replace(/^\//, '');
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    if (uri.query !== 'original') return '';
    try {
      const rel = DiffEditorManager.relOf(uri);
      const text = this.withUnsavedTyping(rel, await this.manager.getBaselineText(rel));
      this.served.set(rel, text);
      return text;
    } catch {
      return '';
    }
  }

  /**
   * Claude-only mode: while you have unsaved typing, show the baseline with your typing folded in, so
   * your own text is not highlighted as an AI change (it is absorbed on save anyway).
   */
  private withUnsavedTyping(rel: string, baseline: string): string {
    const root = this.manager.root;
    if (!root) return baseline;
    const abs = toAbsolute(root, rel);
    const doc = vscode.workspace.textDocuments.find((d) => d.isDirty && d.uri.scheme === 'file' && d.uri.fsPath === abs);
    if (!doc) return baseline;
    const entry = this.manager.getEntry(rel);
    // Nothing pending: every unsaved difference is yours (typing, or Cmd+Z after an Accept/Reject).
    // It is taken over on save, so show it as unchanged now.
    if (!entry) return doc.getText();
    if (entry.diff.currentContent === undefined) return baseline;
    return liveBaseline(rel, baseline, entry.diff.currentContent, doc.getText());
  }

  /**
   * Open the review view (native diff: snapshot on the left, the real file on the right).
   * `allowUnchanged`: also for a file without pending changes (it then looks like a plain editor and
   * shows agent changes as they arrive, without a tab swap).
   */
  async open(
    rel: string,
    preserveFocus = false,
    opts: { allowUnchanged?: boolean; preview?: boolean; selection?: vscode.Range; viewColumn?: vscode.ViewColumn } = {},
  ): Promise<boolean> {
    const entry = this.manager.getEntry(rel);
    const root = this.manager.root;
    if (!root || (!entry && !(opts.allowUnchanged && this.manager.isReviewable(rel)))) return false;
    const status = entry?.status ?? 'modified';
    const name = path.posix.basename(rel);
    // also for a new file: its baseline is '' until Keep, then the file itself, and the diff follows
    const left = DiffEditorManager.originalUri(rel);
    const right = status === 'deleted' ? DiffEditorManager.emptyUri(rel) : vscode.Uri.file(toAbsolute(root, rel));
    const suffix = { added: ' — new file', deleted: ' — deleted', modified: '' }[status];
    this.opened.add(rel);
    const release = this.settings.hold();
    try {
      await this.settings.apply(readConfig().inlineDiff);
      // an already-open virtual doc may be stale; the fire is skipped when its text is unchanged
      if (this.served.has(rel)) await this.refreshOriginal(rel);
      await vscode.commands.executeCommand('vscode.diff', left, right, `${name}${suffix}`, {
        preview: opts.preview ?? true,
        preserveFocus,
        viewColumn: opts.viewColumn,
        selection: opts.selection, // open already positioned: no second scroll after the diff appears
      });
    } finally {
      release();
    }
    return true;
  }

  private onModelChange(paths: string[], session: boolean): void {
    if (session && !this.manager.active) {
      this.closeAllDiffTabs();
      void this.settings.restore();
      this.opened.clear();
      return;
    }
    const keepOpen = readConfig().diffView === 'always'; // the review view is the file's editor: keep it
    const gone: string[] = [];
    const nowDeleted: string[] = [];
    const deletionViews = this.deletionViews();
    for (const p of paths) {
      if (!this.opened.has(p)) continue;
      void this.refreshOriginal(p); // baseline may have changed (accepted hunk)
      const entry = this.manager.getEntry(p);
      // A deletion view's right side is empty and stays empty, so once the deletion is kept or undone
      // it has to go, even in "always" mode.
      if ((!keepOpen && !entry) || (deletionViews.has(p) && entry?.status !== 'deleted')) gone.push(p);
      // the agent deleted a file that is open as the plain review view: its buffer still holds the old text,
      // so that view shows no difference at all. It has to become the deletion view (old text in red).
      else if (entry?.status === 'deleted' && !deletionViews.has(p) && this.realFileTabs(p).length) nowDeleted.push(p);
    }
    if (nowDeleted.length) void this.showAsDeleted(nowDeleted);
    if (gone.length) {
      this.closeDiffTabs(new Set(gone));
      gone.forEach((p) => this.opened.delete(p));
    }
  }

  private diffTabs(): vscode.Tab[] {
    return vscode.window.tabGroups.all.flatMap((g) =>
      g.tabs.filter((t) => t.input instanceof vscode.TabInputTextDiff && t.input.original.scheme === BASE_SCHEME),
    );
  }

  /** Open review diffs of `rel` whose right side is the real file. */
  private realFileTabs(rel: string): vscode.Tab[] {
    return this.diffTabs().filter((t) => {
      const input = t.input as vscode.TabInputTextDiff;
      return input.modified.scheme === 'file' && DiffEditorManager.relOf(input.original) === rel;
    });
  }

  /** Replace the review view of each file (in the same column) with the view of its deletion. */
  private async showAsDeleted(rels: string[]): Promise<void> {
    for (const rel of rels) {
      const tabs = this.realFileTabs(rel);
      const active = tabs.find((t) => t.isActive && t.group.isActive);
      const column = (active ?? tabs[0])?.group.viewColumn;
      const root = this.manager.root;
      // never close a buffer with unsaved typing: that would ask to save it
      if (!tabs.length || !root || vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.fsPath === toAbsolute(root, rel))) continue;
      await vscode.window.tabGroups.close(tabs);
      if (this.manager.getEntry(rel)?.status !== 'deleted') continue; // undone in the meantime
      await this.open(rel, !active, { preview: false, viewColumn: column });
    }
  }

  /** Files whose open review diff shows them deleted. */
  private deletionViews(): Set<string> {
    const inputs = this.diffTabs().map((t) => t.input as vscode.TabInputTextDiff);
    return new Set(inputs.filter((i) => i.modified.scheme === BASE_SCHEME).map((i) => DiffEditorManager.relOf(i.modified)));
  }

  private closeDiffTabs(rels: Set<string>): void {
    const tabs = this.diffTabs().filter((t) => rels.has(DiffEditorManager.relOf((t.input as vscode.TabInputTextDiff).original)));
    if (!tabs.length) return;
    // The diff being looked at is replaced by the next pending file (openNextAfterReview) or turns
    // back into the plain file, instead of just vanishing.
    const activeTab = tabs.find((t) => t.isActive && t.group.isActive);
    const activeInput = activeTab?.input as vscode.TabInputTextDiff | undefined;
    const root = this.manager.root;
    const rel = activeInput && DiffEditorManager.relOf(activeInput.original);
    const replace = activeTab && activeInput && rel && root && {
      rel,
      // the file on disk, also for a deletion view (an Undo brought it back)
      uri: vscode.Uri.file(toAbsolute(root, rel)),
      viewColumn: activeTab.group.viewColumn,
      selection: vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === activeInput.modified.toString())?.selection,
    };
    const closingAt = Date.now();
    void vscode.window.tabGroups.close(tabs).then(async () => {
      // never steal the editor later: only act right away, and only while still reviewing
      if (!replace || !this.manager.active || Date.now() - closingAt > 1500) return;
      const next = readConfig().openNextAfterReview ? this.manager.nextPending(replace.rel) : undefined;
      if (next) {
        await this.openAt(next, 1);
        return;
      }
      try {
        await vscode.window.showTextDocument(replace.uri, { viewColumn: replace.viewColumn, selection: replace.selection, preview: false });
      } catch {
        /* file is gone */
      }
    });
  }

  /** Open the review diff for `rel` and put the cursor on its first (or last) hunk. */
  async openAt(rel: string, direction: 1 | -1): Promise<boolean> {
    if (!(await this.open(rel))) return false;
    const entry = this.manager.getEntry(rel);
    const ed = vscode.window.activeTextEditor;
    const root = this.manager.root;
    if (!entry || !ed || !root || ed.document.uri.fsPath !== toAbsolute(root, rel)) return true;
    const hunk = direction === 1 ? entry.diff.hunks[0] : entry.diff.hunks[entry.diff.hunks.length - 1];
    if (hunk) {
      const l = Math.max(0, Math.min(hunk.newStart - 1, ed.document.lineCount - 1));
      const pos = new vscode.Position(l, 0);
      ed.selection = new vscode.Selection(pos, pos);
      ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
    return true;
  }

  /** True when the active editor tab is the review diff of `rel`. */
  isActiveReviewDiff(rel: string): boolean {
    const t = vscode.window.tabGroups.activeTabGroup.activeTab;
    return !!t && t.input instanceof vscode.TabInputTextDiff && t.input.original.scheme === BASE_SCHEME &&
      DiffEditorManager.relOf(t.input.original) === rel;
  }

  /** Session over: every review view turns back into the plain file (same column, active one focused). */
  private closeAllDiffTabs(): void {
    const tabs = this.diffTabs();
    if (!tabs.length) return;
    const reopen = tabs
      .filter((t) => (t.input as vscode.TabInputTextDiff).modified.scheme === 'file')
      .map((t) => ({
        uri: (t.input as vscode.TabInputTextDiff).modified,
        viewColumn: t.group.viewColumn,
        focus: t.isActive && t.group.isActive,
        background: !t.isActive,
      }))
      .sort((a, b) => Number(a.focus) - Number(b.focus)); // the focused one last
    void vscode.window.tabGroups.close(tabs).then(async () => {
      for (const r of reopen) {
        try {
          await vscode.window.showTextDocument(r.uri, { viewColumn: r.viewColumn, preview: false, preserveFocus: !r.focus, background: r.background } as vscode.TextDocumentShowOptions);
        } catch {
          /* file is gone */
        }
      }
    });
  }

  /** Re-render the diff's left side only if its text changed (each refresh makes VS Code re-diff). */
  private async refreshOriginal(rel: string): Promise<void> {
    try {
      const text = this.withUnsavedTyping(rel, await this.manager.getBaselineText(rel));
      if (text !== this.served.get(rel)) this.emitter.fire(DiffEditorManager.originalUri(rel));
    } catch {
      /* session ended meanwhile */
    }
  }

  /** URIs of the editable (right-hand) side of currently open review diffs. */
  openDiffModifiedUris(): Set<string> {
    return new Set(this.diffTabs().map((t) => (t.input as vscode.TabInputTextDiff).modified.toString()));
  }

  dispose(): void {
    this.liveTimers.forEach((t) => clearTimeout(t));
    this.settings.dispose();
    this.unsub();
    this.subs.forEach((s) => s.dispose());
    this.emitter.dispose();
  }
}
