import * as vscode from 'vscode';
import { DEFAULT_CONFIG, Logger, ReviewConfig } from './types/review-session';

export function readConfig(): ReviewConfig {
  const c = vscode.workspace.getConfiguration('redzone');
  return {
    enabled: c.get('enabled', DEFAULT_CONFIG.enabled),
    maxFileSize: c.get('maxFileSize', DEFAULT_CONFIG.maxFileSize),
    excludePatterns: c.get('excludePatterns', DEFAULT_CONFIG.excludePatterns),
    debounceMs: c.get('debounceMs', DEFAULT_CONFIG.debounceMs),
    showAcceptedFiles: c.get('showAcceptedFiles', DEFAULT_CONFIG.showAcceptedFiles),
    expandFiles: c.get('expandFiles', DEFAULT_CONFIG.expandFiles),
    snapshotMemoryBudget: c.get('snapshotMemoryBudget', DEFAULT_CONFIG.snapshotMemoryBudget),
    respectGitignore: c.get('respectGitignore', DEFAULT_CONFIG.respectGitignore),
    openNextAfterReview: c.get('openNextAfterReview', DEFAULT_CONFIG.openNextAfterReview),
    jumpToNextHunk: c.get('jumpToNextHunk', DEFAULT_CONFIG.jumpToNextHunk),
    autoStartSession: c.get('autoStartSession', DEFAULT_CONFIG.autoStartSession),
    keepOnCommit: c.get('keepOnCommit', DEFAULT_CONFIG.keepOnCommit),
    autoInstallHooks: c.get('autoInstallHooks', DEFAULT_CONFIG.autoInstallHooks),
    inlineDiff: c.get('inlineDiff', DEFAULT_CONFIG.inlineDiff),
    diffView: c.get('diffView', DEFAULT_CONFIG.diffView),
    codeLensStyle: c.get('codeLensStyle', DEFAULT_CONFIG.codeLensStyle),
    selectionButton: c.get('selectionButton', DEFAULT_CONFIG.selectionButton),
  };
}

/** Logger that writes to the dedicated "Redzone" output channel. Never logs file contents. */
export function createLogger(channel: vscode.OutputChannel): Logger {
  const write = (level: string, msg: string) => channel.appendLine(`${new Date().toISOString()} [${level}] ${msg}`);
  return {
    info: (m) => write('info', m),
    warn: (m) => write('warn', m),
    error: (m) => write('error', m),
  };
}
