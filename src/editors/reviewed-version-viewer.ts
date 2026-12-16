import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ReviewManager } from '../core/review-manager';
import { FileVersion } from '../types/changed-file';
import { formatTimeOrDate } from '../utils/time';
import { toAbsolute } from '../utils/path-utils';
import { VERSION_LOOK } from '../ui/version-look';

const VERSION_SCHEME = 'redzone-reviewed';
/** The right side of the diff while the file does not exist. */
const NOTHING = 'nothing';

/**
 * Shows a kept version of a reviewed file: a read-only copy on the left, the file as it is now on the
 * right (or nothing, while it does not exist). The copies live in the snapshot storage.
 */
export class ReviewedVersionViewer implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly subs: vscode.Disposable[] = [];
  private readonly unsubscribe: () => void;

  constructor(private readonly manager: ReviewManager) {
    this.subs.push(vscode.workspace.registerTextDocumentContentProvider(VERSION_SCHEME, this));
    this.unsubscribe = manager.onDidChange(() => void this.updateTabs());
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    return uri.query === NOTHING ? '' : ((await this.manager.getVersionText(uri.query)) ?? '');
  }

  async open(rel: string, version: FileVersion): Promise<void> {
    if (!version.key) return;
    const title = `${path.posix.basename(rel)} — ${VERSION_LOOK[version.decision].label} ${formatTimeOrDate(version.at)} ↔ now`;
    await this.showDiff(rel, version.key, title, { preview: true });
  }

  private async showDiff(rel: string, key: string, title: string, options: vscode.TextDocumentShowOptions): Promise<void> {
    const root = this.manager.root;
    if (!root) return;
    const abs = toAbsolute(root, rel);
    const left = vscode.Uri.from({ scheme: VERSION_SCHEME, path: `/${rel}`, query: key });
    const right = fs.existsSync(abs) ? vscode.Uri.file(abs) : vscode.Uri.from({ scheme: VERSION_SCHEME, path: `/${rel}`, query: NOTHING });
    await vscode.commands.executeCommand('vscode.diff', left, right, title, options);
  }

  /**
   * After any change: a tab whose version is gone (session over, reset, pushed out by newer ones) is
   * closed; one that compares with nothing while the file is back (restored) is reopened with the file.
   */
  private async updateTabs(): Promise<void> {
    const root = this.manager.root;
    for (const tab of vscode.window.tabGroups.all.flatMap((g) => g.tabs)) {
      if (!(tab.input instanceof vscode.TabInputTextDiff) || tab.input.original.scheme !== VERSION_SCHEME) continue;
      const { original, modified } = tab.input;
      const rel = original.path.slice(1);
      const fileIsBack = modified.query === NOTHING && !!root && fs.existsSync(toAbsolute(root, rel));
      if (this.manager.hasVersion(original.query) && !fileIsBack) continue;
      await vscode.window.tabGroups.close(tab);
      if (fileIsBack && this.manager.hasVersion(original.query)) {
        await this.showDiff(rel, original.query, tab.label, { preview: tab.isPreview, preserveFocus: true, viewColumn: tab.group.viewColumn });
      }
    }
  }

  dispose(): void {
    this.unsubscribe();
    this.subs.forEach((s) => s.dispose());
  }
}
