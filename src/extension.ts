import * as path from 'path';
import * as vscode from 'vscode';
import { AgentTracking } from './agent/agent-tracking';
import { registerCommands } from './commands/register';
import { CommitKeeper } from './commands/keep-on-commit';
import { Services } from './commands/services';
import { startSession } from './commands/start-session';
import { activeReviewPath } from './commands/targets';
import { ReviewManager } from './core/review-manager';
import { removeStaleSessions } from './storage/spill-sessions';
import { DecorationManager } from './editors/decoration-manager';
import { BASE_SCHEME, DiffEditorManager } from './editors/diff-editor-manager';
import { editorHooks } from './editors/editor-hooks';
import { HunkCodeLensProvider } from './editors/hunk-code-lens';
import { ManualEditTracker } from './editors/manual-edit-tracker';
import { ReviewedVersionViewer } from './editors/reviewed-version-viewer';
import { ReviewTabSwapper } from './editors/review-tab-swapper';
import { SelectionCodeLensProvider } from './editors/selection-code-lens';
import { ReviewDecorationProvider } from './providers/review-decorations';
import { ReviewTreeProvider } from './providers/review-tree-provider';
import { SendDropController } from './providers/send-drop';
import { sendUris } from './commands/send-to-claude';
import { Problems } from './ui/problems';
import { SettingToggles } from './ui/setting-toggles';
import { SessionGuard } from './ui/session-guard';
import { CHANGES_VIEW_ID } from './ui/view-ids';
import { UiState } from './ui/ui-state';
import { createLogger, readConfig } from './vscode-config';
import { GitWatcher } from './watchers/git-watcher';
import { WorkspaceWatcher } from './watchers/workspace-watcher';

let activeManager: ReviewManager | undefined;

/** Handed to the integration tests; not a public API. */
export interface ExtensionApi {
  manager: ReviewManager;
  diffs: DiffEditorManager;
  tree: ReviewTreeProvider;
  manualEdits: ManualEditTracker;
}

export function activate(context: vscode.ExtensionContext): ExtensionApi {
  const output = vscode.window.createOutputChannel('Redzone');
  const logger = createLogger(output);

  // Snapshot files a crashed window left behind. Not awaited: activation must stay instant. The folder is
  // shared by every VS Code window, so only sessions of processes that are gone are removed.
  const spillDir = path.join(context.globalStorageUri.fsPath, 'snapshots');
  void removeStaleSessions(spillDir);

  const problems: Problems = new Problems(logger, () => {
    tree.refresh();
    ui.update();
  });

  // Who wrote a change: the agent's activity log and the counter of ignored changes
  const tracking: AgentTracking = new AgentTracking((event) => {
    manager.ingestAgentEvent(event);
    problems.clear('claude-silent'); // an event came in: the hooks work
  });

  // The review core
  const manager: ReviewManager = new ReviewManager({
    getConfig: readConfig,
    spillDir,
    logger,
    hooks: editorHooks,
    attribution: tracking.activity,
    onAbsorbed: () => {
      if (tracking.noteIgnored()) {
        void vscode.window.showWarningMessage(
          'Redzone: several file changes were ignored because no Claude Code activity was detected. If Claude is running and its edits are missing, restart it once so it loads the hooks.',
        );
        problems.set({
          id: 'claude-silent',
          title: 'Claude Code is not reporting its edits',
          detail: 'Several file changes were ignored because no Claude Code activity was detected. Restart Claude Code in this project once so it loads the hooks.',
        });
      }
      ui.update();
    },
  });
  activeManager = manager;

  // Editors and views
  const watcher = new WorkspaceWatcher();
  const diffs = new DiffEditorManager(manager, context.globalState);
  const versions = new ReviewedVersionViewer(manager);
  const services: Services = { manager, diffs, versions, watcher, logger, problems, output, globalState: context.globalState };
  const tree = new ReviewTreeProvider(manager, readConfig, context.extensionUri, problems);
  const treeView = vscode.window.createTreeView(CHANGES_VIEW_ID, {
    treeDataProvider: tree,
    showCollapseAll: true,
    canSelectMany: true,
    dragAndDropController: new SendDropController((uris) => sendDropped(uris)),
  });
  async function sendDropped(uris: vscode.Uri[]): Promise<boolean> {
    const ok = await sendUris(services, uris);
    if (ok) {
      vscode.window.setStatusBarMessage(`$(send) Sent ${uris.length === 1 ? '1 item' : `${uris.length} items`} to Claude`, 4000);
    }
    return ok;
  }
  const lens = new HunkCodeLensProvider(manager);
  const manualEdits = new ManualEditTracker(manager);
  const selectionLens = new SelectionCodeLensProvider(manager);

  // mirrors of the review state (menus, badge, status bar) and the guard that ends sessions
  const ui: UiState = new UiState(manager, treeView, tracking, problems, () => !!activeReviewPath(services));
  const commitKeeper = new CommitKeeper(services);
  const guard = new SessionGuard(manager, watcher, () => tree.refresh());

  context.subscriptions.push(
    output,
    watcher,
    diffs,
    versions,
    tree,
    treeView,
    lens,
    selectionLens,
    manualEdits,
    ui,
    guard,
    new SettingToggles(),
    new GitWatcher({ onBranchChange: () => {
        void manager.noteBranchSwitch();
        ui.update();
        tree.refresh();
      }, onHeadLog: () => void commitKeeper.run() }),
    { dispose: () => tracking.dispose() },
    { dispose: manager.onDidChange(() => ui.update()) },
    vscode.window.onDidChangeActiveTextEditor(() => ui.update()),
    new DecorationManager(manager, diffs, context.extensionUri),
    new ReviewTabSwapper(manager, diffs, (message) => logger.info(message)),
    vscode.window.registerFileDecorationProvider(new ReviewDecorationProvider()),
    vscode.languages.registerCodeLensProvider([{ scheme: 'file' }, { scheme: BASE_SCHEME }], lens),
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, selectionLens),
  );
  registerCommands(context, services);

  // A window that crashed mid-review may have left VS Code's diff settings switched; put them back.
  if (!diffs.settings.hasReviewDiffOpen()) void diffs.settings.restore();
  ui.update();
  logger.info('Redzone activated.');

  const config = readConfig();
  if (config.enabled && config.autoStartSession && vscode.workspace.workspaceFolders?.length) {
    void startSession(services, { silent: true }); // in the background: no prompts, no focus change
  }
  return { manager, diffs, tree, manualEdits };
}

export async function deactivate(): Promise<void> {
  await activeManager?.dispose();
  activeManager = undefined;
}
