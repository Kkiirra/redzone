import * as vscode from 'vscode';
import { acceptAll } from './accept-all';
import { acceptFile } from './accept-file';
import { installHooks, removeHooks } from './claude-hooks-commands';
import { finishSession, resetSession } from './finish-session';
import { acceptHunk, rejectHunk } from './hunk-commands';
import { openDiff } from './open-diff';
import { restoreVersion } from './restore-version';
import type { VersionNode } from '../providers/review-tree-provider';
import { rejectAll } from './reject-all';
import { rejectFile } from './reject-file';
import { sendFile, sendHunk, sendSelection } from './send-to-claude';
import { gotoChange, reviewNext } from './review-flow';
import { ToggleSetting, toggleSetting } from '../ui/setting-toggles';
import { Services } from './services';
import { startSession } from './start-session';
import { dockBelowClaude } from './view-location';

export function registerCommands(ctx: vscode.ExtensionContext, s: Services): void {
  const reg = (id: string, fn: (...args: any[]) => unknown) =>
    ctx.subscriptions.push(
      vscode.commands.registerCommand(id, async (...args: unknown[]) => {
        const t0 = Date.now();
        try {
          await fn(...args);
          const ms = Date.now() - t0;
          if (ms > 150) s.logger.info(`[perf] ${id} took ${ms} ms`);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          s.logger.error(`Command ${id} failed: ${msg}`);
          void vscode.window.showErrorMessage(`Redzone: ${msg}`);
        }
      }),
    );

  reg('redzone.startSession', () => startSession(s));
  reg('redzone.finishSession', () => finishSession(s));
  reg('redzone.resetSession', () => resetSession(s));
  reg('redzone.openDiff', (arg) => openDiff(s, arg));
  reg('redzone.openVersion', (node: VersionNode) => s.versions.open(node.path, node.version));
  reg('redzone.restoreVersion', (node) => restoreVersion(s, node));
  reg('redzone.acceptFile', (arg, selection) => acceptFile(s, arg, selection));
  reg('redzone.rejectFile', (arg, selection) => rejectFile(s, arg, selection));
  reg('redzone.nextChange', () => gotoChange(s, 1));
  reg('redzone.previousChange', () => gotoChange(s, -1));
  reg('redzone.reviewNext', () => reviewNext(s, 1));
  reg('redzone.acceptHunk', (arg) => acceptHunk(s, arg));
  reg('redzone.rejectHunk', (arg) => rejectHunk(s, arg));
  reg('redzone.sendSelection', () => sendSelection(s));
  // the same actions under a name with "RZ:", for the long context menus of the editor and its tabs
  reg('redzone.sendSelectionMenu', () => sendSelection(s));
  reg('redzone.sendFileMenu', (arg, selection) => sendFile(s, arg, selection));
  reg('redzone.sendHunk', (arg) => sendHunk(s, arg));
  reg('redzone.sendFile', (arg, selection) => sendFile(s, arg, selection));
  reg('redzone.acceptAll', () => acceptAll(s));
  reg('redzone.rejectAll', () => rejectAll(s));
  reg('redzone.refresh', () => s.manager.refresh());
  reg('redzone.installHooks', () => installHooks(s));
  reg('redzone.removeHooks', () => removeHooks(s));
  // a toggle has an "…: On" and an "…: Off" menu entry (only the one matching the setting is shown); both flip it
  const toggle = (command: string, setting: ToggleSetting) => {
    reg(command, () => toggleSetting(setting));
    reg(`${command}Off`, () => toggleSetting(setting));
  };
  toggle('redzone.toggleAutoStart', 'autoStartSession');
  toggle('redzone.toggleOpenNext', 'openNextAfterReview');
  toggle('redzone.toggleJumpToNextHunk', 'jumpToNextHunk');
  toggle('redzone.toggleExpandFiles', 'expandFiles');
  toggle('redzone.toggleKeepOnCommit', 'keepOnCommit');
  toggle('redzone.toggleSelectionButton', 'selectionButton');
  toggle('redzone.toggleRespectGitignore', 'respectGitignore');
  reg('redzone.dockBelowClaude', () => dockBelowClaude());
  reg('redzone.showLog', () => s.output.show(true));
  reg('redzone.clearLog', () => {
    s.output.clear();
    s.manager.resetLogMemory(); // the "why" lines are written once per state: let them be written again
  });
}
