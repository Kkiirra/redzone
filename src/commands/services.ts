import * as vscode from 'vscode';
import { ReviewManager } from '../core/review-manager';
import { DiffEditorManager } from '../editors/diff-editor-manager';
import { ReviewedVersionViewer } from '../editors/reviewed-version-viewer';
import { Logger } from '../types/review-session';
import { Problems } from '../ui/problems';
import { WorkspaceWatcher } from '../watchers/workspace-watcher';

export interface Services {
  manager: ReviewManager;
  diffs: DiffEditorManager;
  versions: ReviewedVersionViewer;
  watcher: WorkspaceWatcher;
  logger: Logger;
  problems: Problems;
  output: vscode.OutputChannel;
  /** Extension-wide memento (survives restarts). */
  globalState: vscode.Memento;
}
