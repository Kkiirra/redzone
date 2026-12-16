import * as path from 'path';
import * as vscode from 'vscode';
import { BASE_SCHEME, DiffEditorManager } from '../editors/diff-editor-manager';
import { liveHunksFor } from '../editors/live-hunks';
import { toRelative } from '../utils/path-utils';
import { Services } from './services';

export interface HunkTarget { path: string; hunkId: string }

/** Path of the pending file a command refers to: tree node, explicit arg, active editor or a quick pick. */
export async function resolveFileTarget(s: Services, arg: unknown, placeHolder: string): Promise<string | undefined> {
  const fromArg = pathFromArg(arg);
  if (fromArg) return fromArg;
  const active = activeReviewPath(s);
  if (active) return active;
  const pending = s.manager.getPending();
  if (pending.length === 0) {
    void vscode.window.showInformationMessage('No pending changes.');
    return undefined;
  }
  const pick = await vscode.window.showQuickPick(
    pending.map((f) => ({
      label: path.posix.basename(f.path),
      description: path.posix.dirname(f.path) === '.' ? '' : path.posix.dirname(f.path),
      detail: `${f.status}  +${f.additions} −${f.deletions}`,
      path: f.path,
    })),
    { placeHolder, matchOnDescription: true },
  );
  return pick?.path;
}

interface NodeLike {
  kind?: string;
  path?: string;
  group?: string;
}

/**
 * All pending paths a command applies to: the tree multi-selection (VS Code passes the clicked node
 * plus the selection), an explicit path, the active editor, finally a quick pick.
 */
export async function resolveFileTargets(
  s: Services,
  arg: unknown,
  selection: unknown,
  placeHolder: string,
): Promise<string[]> {
  const nodes: NodeLike[] = [];
  if (Array.isArray(selection) && selection.length > 0) {
    const clicked = arg as NodeLike | undefined;
    const inSelection = !clicked || selection.some((n: NodeLike) => n?.kind === clicked.kind && n?.path === clicked.path);
    nodes.push(...(inSelection ? (selection as NodeLike[]) : [clicked]));
  } else if (arg && typeof arg === 'object' && 'kind' in arg) {
    nodes.push(arg as NodeLike);
  }
  if (nodes.length) {
    const out = new Set<string>();
    for (const n of nodes) {
      if (n.kind === 'file' && n.group === 'pending' && n.path) out.add(n.path);
    }
    return [...out];
  }
  const one = await resolveFileTarget(s, arg, placeHolder);
  return one ? [one] : [];
}

function pathFromArg(arg: unknown): string | undefined {
  if (typeof arg === 'string') return arg;
  if (arg && typeof arg === 'object' && 'path' in arg && typeof (arg as { path: unknown }).path === 'string') {
    return (arg as { path: string }).path;
  }
  return undefined;
}

/** Pending file shown in the active editor (real file, or either side of a review diff). */
export function activeReviewPath(s: Services): string | undefined {
  const ed = vscode.window.activeTextEditor;
  if (!ed || !s.manager.root) return undefined;
  const rel = relForUri(s, ed.document.uri);
  return rel && s.manager.getEntry(rel) ? rel : undefined;
}

export function relForUri(s: Services, uri: vscode.Uri): string | undefined {
  if (uri.scheme === BASE_SCHEME) return DiffEditorManager.relOf(uri);
  if (uri.scheme === 'file' && s.manager.root) return toRelative(s.manager.root, uri.fsPath);
  return undefined;
}

/** Hunk a command refers to: explicit {path, hunkId}, else the hunk under the cursor, else a quick pick. */
export async function resolveHunkTarget(s: Services, arg: unknown, verb: string): Promise<HunkTarget | undefined> {
  if (arg && typeof arg === 'object' && 'hunkId' in arg && 'path' in arg) return arg as HunkTarget;

  const rel = await resolveFileTarget(s, arg, `Select a file to ${verb} a change in`);
  if (!rel) return undefined;
  const entry = s.manager.getEntry(rel);
  if (!entry) return undefined;
  if (entry.diff.hunks.length <= 1) {
    return entry.diff.hunks[0] ? { path: rel, hunkId: entry.diff.hunks[0].id } : undefined;
  }
  const ed = vscode.window.activeTextEditor;
  if (ed && relForUri(s, ed.document.uri) === rel && ed.document.uri.scheme === 'file') {
    const live = await liveHunksFor(s.manager, ed.document);
    const line = ed.selection.active.line + 1;
    const at = live?.hunks.find((h) => line >= h.newStart && line < h.newStart + Math.max(h.newLines, 1));
    if (at) return { path: rel, hunkId: at.id };
    // cursor is between changes: act on the nearest one instead of asking (title-bar buttons, hotkeys)
    if (live && live.hunks.length) {
      const dist = (h: { newStart: number; newLines: number }) =>
        line < h.newStart ? h.newStart - line : line - (h.newStart + Math.max(h.newLines, 1) - 1);
      const nearest = [...live.hunks].sort((a, b) => dist(a) - dist(b) || a.newStart - b.newStart)[0];
      return { path: rel, hunkId: nearest.id };
    }
  }
  const pick = await vscode.window.showQuickPick(
    entry.diff.hunks.map((h, i) => ({
      label: `Hunk ${i + 1}: line ${h.newStart}`,
      description: `+${h.newLines} −${h.oldLines}`,
      detail: (h.proposedText || h.originalText).split('\n')[0].trim().slice(0, 100),
      hunkId: h.id,
    })),
    { placeHolder: `Select the change to ${verb}` },
  );
  return pick ? { path: rel, hunkId: pick.hunkId } : undefined;
}
