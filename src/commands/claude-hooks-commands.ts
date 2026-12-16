import * as vscode from 'vscode';
import {
  hookInstallState,
  installProjectHooks,
  projectSettingsFile,
  removeAllHooks,
  repairHookScript,
  topUpProjectHooks,
} from '../agent/hook-installer';
import { shellHasNode } from '../agent/node-check';
import { Problem } from '../ui/problems';
import { readConfig } from '../vscode-config';
import { Services } from './services';

const WITHOUT_HOOKS = "Without the hooks Redzone cannot tell Claude's changes from yours, so no changes are listed.";

const hooksMissing = (): Problem => ({
  id: 'hooks',
  title: 'Claude Code hooks are not installed',
  detail: `${WITHOUT_HOOKS} Click to install them into this project's .claude/settings.local.json (kept out of git).`,
  fix: { label: 'Install', command: 'redzone.installHooks' },
});

const hooksBroken = (reason: string): Problem => ({
  id: 'hooks',
  title: 'Claude Code hooks could not be set up',
  detail: `${reason} ${WITHOUT_HOOKS} Fix the cause, then click to retry.`,
  fix: { label: 'Retry', command: 'redzone.installHooks' },
});

const nodeMissing: Problem = {
  id: 'node',
  title: 'Node.js was not found in your shell',
  detail:
    "Claude Code runs the hooks as `node ~/.redzone/hook.js`. Without node on the PATH they fail silently and Redzone sees none of Claude's edits. Install Node.js (or add it to the PATH of the shell Claude Code runs in), then restart Claude Code.",
};

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function currentProjectRoot(s: Services): string | undefined {
  return s.manager.root ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/**
 * Install both hooks into the project's .claude/settings.local.json (kept out of git), and remind the
 * user to restart Claude Code, which reads its hooks only at startup.
 */
async function applyProjectHooks(s: Services, root: string): Promise<void> {
  const file = projectSettingsFile(root);
  try {
    installProjectHooks(root);
  } catch (e) {
    s.problems.set(hooksBroken(`Could not update ${file} (it must be valid JSON): ${errorText(e)}.`));
    void vscode.window.showErrorMessage(`Redzone: could not install the hooks for this project (${errorText(e)}). Nothing was changed.`);
    return;
  }
  s.problems.clear('hooks');
  s.logger.info(`Claude Code hooks installed in ${file} (excluded from git via .git/info/exclude).`);
  void vscode.window.showInformationMessage(
    "Redzone: Claude Code hooks added to this project's .claude/settings.local.json (kept out of git). Restart Claude Code in this project once so it loads them.",
  );
}

export async function installHooks(s: Services): Promise<void> {
  const root = currentProjectRoot(s);
  if (!root) {
    void vscode.window.showErrorMessage('Redzone: open a project folder first.');
    return;
  }
  await applyProjectHooks(s, root);
}

export async function removeHooks(s: Services): Promise<void> {
  try {
    removeAllHooks(currentProjectRoot(s));
  } catch (e) {
    void vscode.window.showErrorMessage(`Redzone: could not remove the hooks (${errorText(e)}).`);
    return;
  }
  s.problems.clear('hooks'); // the user turned them off: not a problem to report
  s.logger.info('Claude Code hooks removed.');
  void vscode.window.showInformationMessage('Redzone: hooks removed. All file changes will be reviewed again.');
}

/**
 * Claude-only tracking needs the hooks, so make sure this project has them, and report whatever stands
 * in the way. When they are missing, `redzone.autoInstallHooks` decides: 'always' installs them,
 * 'ask' (default) asks once per project, 'never' leaves them out. Either way the panel says so until
 * they are in place.
 */
export async function ensureHooks(s: Services): Promise<void> {
  const root = s.manager.root;
  if (!root) return;
  void shellHasNode().then((found) => found === false && s.problems.set(nodeMissing));

  // Settings that call a script which is gone make every hook fail silently: put the script back first.
  try {
    if (repairHookScript(root)) s.logger.info('The Claude Code hook script was missing or outdated and has been rewritten.');
  } catch (e) {
    s.problems.set(hooksBroken(`Could not write ~/.redzone/hook.js: ${errorText(e)}.`));
    return;
  }
  try {
    if (topUpProjectHooks(root)) s.logger.info('Added the hooks that close an unfinished tool call to .claude/settings.local.json (restart Claude Code to load them).');
  } catch (e) {
    s.logger.error(`Could not add the hooks that close an unfinished tool call: ${errorText(e)}`);
  }
  if (hookInstallState(root) === 'complete') {
    s.problems.clear('hooks');
    return;
  }
  s.problems.set(hooksMissing());
  await offerHooks(s, root);
}

const askedThisWindow = new Set<string>();

async function offerHooks(s: Services, root: string): Promise<void> {
  const mode = readConfig().autoInstallHooks;
  const declinedKey = `redzone.hooksDeclined:${root}`;
  if (mode === 'never' || s.globalState.get<boolean>(declinedKey)) return;
  if (mode === 'always') return applyProjectHooks(s, root);

  if (askedThisWindow.has(root)) return;
  askedThisWindow.add(root);
  const pick = await vscode.window.showInformationMessage(
    "Redzone: install the Claude Code hooks for this project, so that only Claude's changes are reviewed (not your typing, ruff or prettier)? They go into .claude/settings.local.json, kept out of git. Until then no changes are listed.",
    'Install',
    'Always Install',
    'Not for This Project',
  );
  if (pick === 'Always Install') {
    await vscode.workspace.getConfiguration('redzone').update('autoInstallHooks', 'always', vscode.ConfigurationTarget.Global);
  }
  if (pick === 'Install' || pick === 'Always Install') {
    await applyProjectHooks(s, root);
  } else if (pick === 'Not for This Project') {
    await s.globalState.update(declinedKey, true);
  }
}
