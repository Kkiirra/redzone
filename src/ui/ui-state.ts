import * as vscode from 'vscode';
import { AgentTracking } from '../agent/agent-tracking';
import { ReviewManager } from '../core/review-manager';
import { readGitBranch } from '../utils/git';
import { Problem, Problems } from './problems';
import { ContextKeys } from './context-keys';
import { describeSession } from './session-summary';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Everything on screen that merely mirrors the review state: context keys for menus, the badge on the
 * AI Changes view, the status bar item, and whether the hook log is being followed.
 */
export class UiState implements vscode.Disposable {
  private readonly statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  private readonly keys = new ContextKeys();

  constructor(
    private readonly manager: ReviewManager,
    private readonly treeView: vscode.TreeView<unknown>,
    private readonly tracking: AgentTracking,
    private readonly problems: Problems,
    /** Is the file in the active editor waiting for review? */
    private readonly activeFilePending: () => boolean,
  ) {}

  update(): void {
    const { manager } = this;
    const active = manager.active;
    const { pending } = manager.info();

    this.keys.set('redzone.sessionActive', active);
    this.keys.set('redzone.hasPending', active && pending > 0);
    this.keys.set('redzone.activeFilePending', active && this.activeFilePending());
    this.updateBadge(active ? pending : 0);
    this.treeView.description = active && manager.root ? readGitBranch(manager.root) : undefined;
    this.tracking.follow(manager.session.isActive || manager.session.isStarting);
    this.updateStatusBar(active, pending);
  }

  private updateBadge(count: number): void {
    if ((this.treeView.badge?.value ?? 0) === count) return;
    this.treeView.badge = count ? { value: count, tooltip: `${plural(count, 'file')} pending review` } : undefined;
  }

  private updateStatusBar(active: boolean, pending: number): void {
    const problems = this.problems.list();
    if (problems.length) {
      this.showProblems(problems);
      return;
    }
    this.statusBar.backgroundColor = undefined;
    this.statusBar.command = 'redzone.reviewNext';
    if (!active) {
      this.statusBar.hide();
      return;
    }
    const ignored = this.tracking.ignoredCount;
    this.statusBar.text = pending > 0 ? `$(diff) ${plural(pending, 'change')}` : '$(eye) Redzone';
    this.statusBar.tooltip = [
      pending > 0
        ? 'Click to review the next changed file (Ctrl/Cmd+Alt+. for the next change)'
        : 'Redzone session is active: no pending changes',
      describeSession(this.manager.info()),
      ignored > 0 ? `${plural(ignored, 'non-Claude change')} ignored` : undefined,
    ]
      .filter(Boolean)
      .join('\n');
    this.statusBar.show();
  }

  /** A red item that opens the Redzone panel, where the problems are listed. */
  private showProblems(problems: Problem[]): void {
    this.statusBar.text = `$(error) Redzone: ${problems.length === 1 ? 'setup problem' : plural(problems.length, 'setup problem')}`;
    this.statusBar.tooltip = problems.map((p) => p.title).join('\n');
    this.statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
    this.statusBar.command = 'workbench.view.extension.redzone';
    this.statusBar.show();
  }

  dispose(): void {
    this.statusBar.dispose();
  }
}
