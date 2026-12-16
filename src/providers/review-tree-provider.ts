import * as path from 'path';
import * as vscode from 'vscode';
import { ReviewManager } from '../core/review-manager';
import { DiffHunk } from '../diff/diff-types';
import { hunkTitle } from '../diff/hunk-title';
import { ChangedFile, FileVersion, ResolvedFile } from '../types/changed-file';
import { ReviewConfig } from '../types/review-session';
import { formatTimeOrDate } from '../utils/time';
import { readGitBranch } from '../utils/git';
import { Problem, Problems } from '../ui/problems';
import { lineStats, totalLineStats } from '../ui/line-stats';
import { VERSION_LOOK } from '../ui/version-look';
import { reviewItemUri } from './review-decorations';

/** Files with more changes than this say how many in their description. */
const MANY_HUNKS = 5;

type Group = 'pending' | 'resolved';
export type TreeNode = ProblemNode | HintNode | GroupNode | BranchNode | SessionNode | FileNode | HunkNode | VersionNode;
/** A red row: something stops Redzone from working properly (see ui/problems.ts). */
interface ProblemNode { kind: 'problem'; problem: Problem }
/** The first row: says that files and folders can be dropped on the tree (they are sent to the Claude Code chat). */
interface HintNode { kind: 'hint' }
/** "Pending" or "Reviewed": a folder of files. */
interface GroupNode { kind: 'group'; group: Group; count: number }
/** The repository and branch the pending changes are in: one row above the agent sessions. */
interface BranchNode { kind: 'branch'; sessions: SessionNode[] }
/** One agent session (the hook's session_id) and the pending files it wrote. */
interface SessionNode { kind: 'session'; sid?: string; files: FileNode[] }
export interface FileNode { kind: 'file'; group: Group; path: string; pending?: ChangedFile; resolved?: ResolvedFile }

/** One of the kept versions of a reviewed file (newest first). */
export interface VersionNode { kind: 'version'; path: string; version: FileVersion }

export interface HunkNode { kind: 'hunk'; path: string; hunkId: string; hunk: DiffHunk }

export class ReviewTreeProvider implements vscode.TreeDataProvider<TreeNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<TreeNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly sub: () => void;
  private cache?: { pending: FileNode[]; resolved: FileNode[] };
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly manager: ReviewManager,
    private readonly getConfig: () => ReviewConfig,
    private readonly extensionUri: vscode.Uri,
    private readonly problems: Problems,
  ) {
    this.sub = manager.onDidChange(() => this.refresh());
  }

  /** Coalesces bursts of model changes into a single tree refresh. */
  refresh(): void {
    this.cache = undefined;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.emitter.fire(undefined);
    }, 100);
  }

  dispose(): void {
    this.sub();
    if (this.timer) clearTimeout(this.timer);
    this.emitter.dispose();
  }

  /**
   * Setup problems first, then "Pending" (files waiting for review) and "Reviewed" (newest first) once
   * there is something in it. With no session and no problems the tree is empty, which shows the
   * welcome text (package.json viewsWelcome).
   */
  getChildren(element?: TreeNode): TreeNode[] {
    if (!element) {
      const problems = this.problems.list().map((problem): ProblemNode => ({ kind: 'problem', problem }));
      return this.manager.active ? [...problems, ...this.reviewNodes()] : problems;
    }
    if (element.kind === 'group') {
      const files = this.files()[element.group];
      return element.group === 'pending' && files.length ? [this.branchNode(files)] : files;
    }
    if (element.kind === 'branch') return element.sessions;
    if (element.kind === 'session') return element.files;
    if (element.kind === 'file' && element.resolved) {
      return element.resolved.versions.map((version): VersionNode => ({ kind: 'version', path: element.path, version }));
    }
    if (element.kind === 'file' && element.pending) {
      return element.pending.diff.hunks.map((hunk): HunkNode => ({ kind: 'hunk', path: element.path, hunkId: hunk.id, hunk }));
    }
    return [];
  }

  private reviewNodes(): TreeNode[] {
    const { pending, resolved } = this.files();
    const nodes: TreeNode[] = [{ kind: 'hint' }, { kind: 'group', group: 'pending', count: pending.length }];
    if (resolved.length) nodes.push({ kind: 'group', group: 'resolved', count: resolved.length });
    return nodes;
  }

  getTreeItem(node: TreeNode): vscode.TreeItem {
    switch (node.kind) {
      case 'problem':
        return this.problemItem(node.problem);
      case 'hint':
        return this.hintItem();
      case 'group':
        return this.groupItem(node);
      case 'branch':
        return this.branchItem();
      case 'session':
        return this.sessionItem(node);
      case 'hunk':
        return this.hunkItem(node);
      case 'version':
        return this.versionItem(node);
      case 'file':
        return node.pending ? this.pendingFileItem(node, node.pending) : this.resolvedFileItem(node, node.resolved!);
    }
  }

  private problemItem(p: Problem): vscode.TreeItem {
    const fix = p.fix ?? { label: 'Show log', command: 'redzone.showLog' };
    const item = new vscode.TreeItem(p.title, vscode.TreeItemCollapsibleState.None);
    item.id = `problem:${p.id}`;
    item.iconPath = new vscode.ThemeIcon('error', new vscode.ThemeColor('errorForeground'));
    item.description = fix.label;
    item.tooltip = p.detail;
    item.command = { command: fix.command, title: fix.label };
    return item;
  }

  private hintItem(): vscode.TreeItem {
    const item = new vscode.TreeItem('Drag files or folders here', vscode.TreeItemCollapsibleState.None);
    item.id = 'hint';
    item.description = 'to send them to Claude';
    item.iconPath = new vscode.ThemeIcon('send', new vscode.ThemeColor('charts.blue'));
    item.tooltip = 'Drop files or folders from the Explorer anywhere on this list to put them into the Claude Code chat.';
    return item;
  }

  private groupItem(node: GroupNode): vscode.TreeItem {
    if (node.group === 'resolved') {
      const item = new vscode.TreeItem(`Reviewed ${plural(node.count, 'file')}`, vscode.TreeItemCollapsibleState.Expanded);
      item.id = 'group:resolved';
      item.iconPath = new vscode.ThemeIcon('check-all');
      return item;
    }
    const item = new vscode.TreeItem(
      `Pending ${plural(node.count, 'file')}`,
      node.count ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None,
    );
    // VS Code keeps the collapsed state of an id it has seen, and an empty (non-collapsible) row counts as
    // collapsed: a new id when the first file arrives makes the row open itself. Later it stays as you left it.
    item.id = node.count ? 'group:pending' : 'group:pending:empty';
    item.iconPath = new vscode.ThemeIcon('eye');
    if (!node.count) item.description = 'No pending changes';
    return item;
  }

  /** Pending files grouped by the session that wrote them, in the order of the review walk. */
  private branchNode(files: FileNode[]): BranchNode {
    const bySession = new Map<string | undefined, FileNode[]>();
    for (const f of files) {
      const sid = f.pending?.sessionId;
      bySession.set(sid, [...(bySession.get(sid) ?? []), f]);
    }
    return { kind: 'branch', sessions: [...bySession].map(([sid, list]): SessionNode => ({ kind: 'session', sid, files: list })) };
  }

  private branchItem(): vscode.TreeItem {
    const root = this.manager.root;
    const branch = root ? readGitBranch(root) : undefined;
    const item = new vscode.TreeItem(root ? path.basename(root) : 'Workspace', vscode.TreeItemCollapsibleState.Expanded);
    item.id = 'branch:pending';
    item.iconPath = new vscode.ThemeIcon('folder');
    item.description = branch;
    item.tooltip = [root, branch && `Branch: ${branch}`].filter(Boolean).join('\n');
    return item;
  }

  private sessionItem(node: SessionNode): vscode.TreeItem {
    const item = new vscode.TreeItem(node.sid ? `Claude session ${node.sid.slice(0, 8)}` : 'Claude session', vscode.TreeItemCollapsibleState.Expanded);
    item.id = `session:${node.sid ?? 'unknown'}`;
    item.iconPath = new vscode.ThemeIcon('sparkle');
    item.description = sessionSummary(node.files);
    item.tooltip = node.sid ? `Claude Code session ${node.sid}` : 'Changes the hooks did not attribute to a session';
    return item;
  }

  private hunkItem(node: HunkNode): vscode.TreeItem {
    const h = node.hunk;
    const status = !h.oldLines ? 'added' : !h.newLines ? 'deleted' : 'modified';
    const item = new vscode.TreeItem(hunkTitle(h), vscode.TreeItemCollapsibleState.None);
    item.id = `hunk:${node.path}:${h.id}`;
    item.description = [`L${h.newStart}`, h.newLines && `+${h.newLines}`, h.oldLines && `−${h.oldLines}`].filter(Boolean).join(' ');
    item.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'icons', `hunk-${status}.svg`);
    item.resourceUri = reviewItemUri(`${node.path}#${h.id}`, { status });
    // a deleted file has nothing to point the Claude chat at: its rows get a value the "send" actions do not match
    item.contextValue = this.manager.getEntry(node.path)?.status === 'deleted' ? 'hunk.pending.deleted' : 'hunk.pending';
    item.command = { command: 'redzone.openDiff', title: 'Open Hunk', arguments: [node] };
    item.tooltip = ''; // no hover: the diff itself is one click away
    return item;
  }

  private pendingFileItem(node: FileNode, f: ChangedFile): vscode.TreeItem {
    const item = new vscode.TreeItem(path.posix.basename(node.path), this.hunksState(f.diff.hunks.length));
    // the setting is part of the id: VS Code remembers the state of an id, and a changed setting should apply
    item.id = `file:pending:${this.getConfig().expandFiles ? 'open' : 'closed'}:${node.path}`;
    item.resourceUri = reviewItemUri(node.path, { status: f.status });
    item.iconPath = vscode.ThemeIcon.File; // not the folder icon VS Code picks for a row with children
    const stats = lineStats(f.additions, f.deletions);
    const rename = f.renamedFrom ? `← ${f.renamedFrom}` : f.renamedTo ? `→ ${f.renamedTo}` : '';
    const count = f.diff.hunks.length > MANY_HUNKS ? `· ${f.diff.hunks.length} changes` : '';
    item.description = [stats, count, rename, dirOf(node.path)].filter(Boolean).join('  ');
    item.contextValue = f.status === 'deleted' ? 'file.pending.deleted' : 'file.pending';
    item.command = { command: 'redzone.openDiff', title: 'Open Diff', arguments: [node] };
    item.tooltip = '';
    return item;
  }

  private resolvedFileItem(node: FileNode, f: ResolvedFile): vscode.TreeItem {
    const item = new vscode.TreeItem(path.posix.basename(node.path), vscode.TreeItemCollapsibleState.Collapsed);
    item.id = `file:resolved:${node.path}`;
    item.resourceUri = reviewItemUri(node.path, { decision: f.decision });
    item.iconPath = vscode.ThemeIcon.File;
    // left of the ✓ / ↩ decoration
    item.description = [lineStats(f.additions, f.deletions), formatTimeOrDate(f.resolvedAt), dirOf(node.path)].filter(Boolean).join('  ');
    item.contextValue = 'file.resolved';
    item.tooltip = '';
    return item;
  }

  private versionItem(node: VersionNode): vscode.TreeItem {
    const { version } = node;
    const { icon, label, color } = VERSION_LOOK[version.decision];
    const item = new vscode.TreeItem(formatTimeOrDate(version.at), vscode.TreeItemCollapsibleState.None);
    item.id = `version:${node.path}:${version.key ?? version.at}`;
    item.iconPath = new vscode.ThemeIcon(icon, new vscode.ThemeColor(color));
    item.description = [label, version.gone && 'file removed', !version.key && 'text not kept'].filter(Boolean).join(' · ');
    item.tooltip = '';
    // a version whose text could not be kept can be neither opened nor restored
    item.contextValue = version.key ? 'version' : 'version.empty';
    if (version.key) item.command = { command: 'redzone.openVersion', title: 'Open Version', arguments: [node] };
    return item;
  }

  /** Files start expanded or collapsed by the `expandFiles` setting; a manual toggle is remembered per row. */
  private hunksState(count: number): vscode.TreeItemCollapsibleState {
    if (count === 0) return vscode.TreeItemCollapsibleState.None;
    return this.getConfig().expandFiles ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed;
  }

  private files(): { pending: FileNode[]; resolved: FileNode[] } {
    if (this.cache) return this.cache;
    // the manager's order is the one "Review next" walks through
    const pending = this.manager
      .getPending()
      .map((f) => ({ kind: 'file', group: 'pending', path: f.path, pending: f }) as FileNode);
    const pendingPaths = new Set(pending.map((f) => f.path));
    const resolved = this.getConfig().showAcceptedFiles
      ? this.manager
          .getResolved()
          .filter((r) => !pendingPaths.has(r.path))
          .sort((a, b) => b.resolvedAt - a.resolvedAt)
          .map((r) => ({ kind: 'file', group: 'resolved', path: r.path, resolved: r }) as FileNode)
      : [];
    return (this.cache = { pending, resolved });
  }
}

/** "5 changes in 2 files" for the pending files in `files`. */
/** "7 changes (+312 −87)": what one agent session left to review. */
function sessionSummary(files: FileNode[]): string {
  const pending = files.flatMap((f) => (f.pending ? [f.pending] : []));
  const changes = plural(pending.reduce((n, f) => n + f.diff.hunks.length, 0), 'change');
  const lines = totalLineStats(pending);
  return lines ? `${changes} (${lines})` : changes;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function dirOf(file: string): string {
  const dir = path.posix.dirname(file);
  return dir === '.' ? '' : dir;
}
