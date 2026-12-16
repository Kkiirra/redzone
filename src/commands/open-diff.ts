import * as vscode from 'vscode';
import type { HunkNode } from '../providers/review-tree-provider';
import { Services } from './services';
import { resolveFileTarget } from './targets';

export async function openDiff(s: Services, arg?: unknown): Promise<void> {
  const node = arg as Partial<HunkNode> | undefined;
  if (node?.kind === 'hunk' && node.path && node.hunk) {
    const line = Math.max(0, node.hunk.newStart - 1);
    await s.diffs.open(node.path, false, { selection: new vscode.Range(line, 0, line, 0) });
    return;
  }
  const rel = await resolveFileTarget(s, arg, 'Select a file to diff');
  if (!rel) return;
  if (!(await s.diffs.open(rel))) {
    void vscode.window.showInformationMessage(`"${rel}" has no pending changes.`);
  }
}
