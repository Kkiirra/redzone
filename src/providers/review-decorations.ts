import * as vscode from 'vscode';
import { ChangedFile, ResolvedFile } from '../types/changed-file';

const ITEM_SCHEME = 'redzone-item';

/** What a tree row stands for: a pending file (by change type) or a reviewed one (by decision). */
type Mark = { status: ChangedFile['status'] } | { decision: ResolvedFile['decision'] };

/** The resource URI of a tree row. {@link ReviewDecorationProvider} reads the mark back from it. */
export function reviewItemUri(path: string, mark: Mark): vscode.Uri {
  return vscode.Uri.from({ scheme: ITEM_SCHEME, path: `/${path}`, query: new URLSearchParams(mark).toString() });
}

const color = (id: string) => new vscode.ThemeColor(id);

const BY_STATUS: Record<ChangedFile['status'], vscode.FileDecoration> = {
  modified: new vscode.FileDecoration('M', 'Modified', color('gitDecoration.modifiedResourceForeground')),
  added: new vscode.FileDecoration('A', 'Added', color('gitDecoration.addedResourceForeground')),
  deleted: new vscode.FileDecoration('D', 'Deleted', color('gitDecoration.deletedResourceForeground')),
};

const BY_DECISION: Record<ResolvedFile['decision'], vscode.FileDecoration> = {
  accepted: new vscode.FileDecoration('✓', 'Kept', color('testing.iconPassed')),
  rejected: new vscode.FileDecoration('↩', 'Undone', color('testing.iconFailed')),
};

/** Letter badges (M / A / D) and ✓ / ↩ with colours for tree rows, using the Git decoration colours of the theme. */
export class ReviewDecorationProvider implements vscode.FileDecorationProvider {
  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== ITEM_SCHEME) return undefined;
    const q = new URLSearchParams(uri.query);
    return BY_STATUS[q.get('status') as ChangedFile['status']] ?? BY_DECISION[q.get('decision') as ResolvedFile['decision']];
  }
}
