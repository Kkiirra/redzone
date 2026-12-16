import * as vscode from 'vscode';
import { ReviewManager } from '../core/review-manager';
import { toRelative } from '../utils/path-utils';
import { readConfig } from '../vscode-config';
import { DiffEditorManager } from './diff-editor-manager';

/**
 * Cursor-like: files are shown in the review view (inline diff: removed lines as red lines, added
 * lines green, Accept / Reject above each change). Its right side IS the real file, so it edits like
 * a normal editor.
 *
 * `redzone.diffView`:
 *  - 'always' (default): during a session every reviewable file you open is shown in the review view
 *    right away. Without changes it looks like a plain editor; when the agent edits it, the red/green
 *    lines appear in place, with no tab swap (and no flicker) while the agent works.
 *  - 'off': never; open the diff from the list.
 *
 * Never swaps a document with unsaved edits, and never while another swap is in progress.
 */
export class ReviewTabSwapper implements vscode.Disposable {
  private readonly subs: vscode.Disposable[] = [];
  private busy = false;

  constructor(
    private readonly manager: ReviewManager,
    private readonly diffs: DiffEditorManager,
    private readonly log: (msg: string) => void = () => {},
  ) {
    this.subs.push(
      // A tab opening is the earliest signal; the active-editor event follows a little later.
      vscode.window.tabGroups.onDidChangeTabs((e) => {
        if (e.opened.some((t) => t.input instanceof vscode.TabInputText)) void this.check();
      }),
      vscode.window.onDidChangeActiveTextEditor(() => void this.check()),
      // a session just started: the file you are looking at joins the review view
      { dispose: manager.onDidChange((e) => e.session && void this.check()) },
    );
  }

  private async check(): Promise<void> {
    const mode = readConfig().diffView;
    if (this.busy || !this.manager.active || mode === 'off') return;
    const root = this.manager.root;
    // Decide from the active TAB (it exists before the text editor is ready), not from the editor.
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (!root || !tab || !(tab.input instanceof vscode.TabInputText) || tab.input.uri.scheme !== 'file') return;
    const uri = tab.input.uri;
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    if (doc?.isDirty) return;
    const rel = toRelative(root, uri.fsPath);
    if (!rel) return;
    const entry = this.manager.getEntry(rel);
    if (!entry && !this.manager.isReviewable(rel)) return;
    if (entry?.status === 'deleted') return;

    this.busy = true;
    const t0 = Date.now();
    try {
      const ed = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri.toString());
      const group = tab.group;
      if (!(await this.diffs.open(rel, false, { allowUnchanged: true, preview: tab.isPreview, selection: ed?.selection }))) return;
      // drop the plain tab the review view replaced (a preview tab is already gone)
      const plain = group.tabs.find((t) => t.input instanceof vscode.TabInputText && t.input.uri.toString() === uri.toString());
      if (plain && !plain.isDirty && !plain.isPinned) await vscode.window.tabGroups.close(plain, true);
      const ms = Date.now() - t0;
      if (ms > 120) this.log(`[perf] switching "${rel}" to the review view took ${ms} ms`);
    } finally {
      this.busy = false;
    }
  }

  dispose(): void {
    this.subs.forEach((s) => s.dispose());
  }
}
