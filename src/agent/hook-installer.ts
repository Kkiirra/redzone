import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { dataDir, HOOK_SCRIPT_SOURCE, hookScriptPath } from './hook-script';
import { ClaudeSettings, NO_HOOKS, OurHooks, ourHooks, withHooks, withoutHooks } from './hook-settings';

/**
 * Installs the hooks into the project's `.claude/settings.local.json`, not the user-wide settings:
 * tools that manage `~/.claude/settings.json` (corporate security hooks, say) tend to rewrite its
 * PreToolUse section and would drop ours. The file stays out of git via `.git/info/exclude`. Hooks
 * already in the user settings (older installs) still count.
 */

const userSettingsFile = () => path.join(os.homedir(), '.claude', 'settings.json');

export type HookInstallState = 'complete' | 'partial' | 'none';

export function projectSettingsFile(root: string): string {
  return path.join(root, '.claude', 'settings.local.json');
}

/** Which of our hooks a settings file has. A missing or unreadable file has none. */
function hooksIn(file: string): OurHooks {
  try {
    return ourHooks(readSettings(file));
  } catch {
    return NO_HOOKS;
  }
}

export function projectHooks(root: string): OurHooks {
  return hooksIn(projectSettingsFile(root));
}

/** Our hooks in the user settings and, given `root`, the project settings. */
function hooksAnywhere(root?: string): Pick<OurHooks, 'pre' | 'post'> {
  const user = hooksIn(userSettingsFile());
  const project = root ? projectHooks(root) : NO_HOOKS;
  return { pre: user.pre || project.pre, post: user.post || project.post };
}

/** Both hooks present, only one, or none (in the project or user settings). */
export function hookInstallState(root?: string): HookInstallState {
  if (!fs.existsSync(hookScriptPath())) return 'none';
  const { pre, post } = hooksAnywhere(root);
  if (pre && post) return 'complete';
  return pre || post ? 'partial' : 'none';
}

/**
 * Older installs lack the hooks that close a window (PostToolUseFailure, Interrupt, Stop), so a failed
 * or interrupted call stays open. Adds them without asking, since the user already agreed to our hooks.
 * Returns true if the settings changed.
 */
export function topUpProjectHooks(root: string): boolean {
  const have = projectHooks(root);
  if (!have.pre || !have.post || have.closers) return false;
  installProjectHooks(root);
  return true;
}

/** Write the hook script and add all our hooks to the project's settings.local.json. */
export function installProjectHooks(root: string): void {
  const file = projectSettingsFile(root);
  const current = readSettings(file); // invalid JSON throws here, before anything changes
  writeHookScript();
  writeAtomically(file, withHooks(current));
  excludeFromGit(root, '/.claude/settings.local.json');
}

/** Remove our hooks from the project and user settings. The script stays: other projects share it. */
export function removeAllHooks(root?: string): void {
  if (root) removeFrom(projectSettingsFile(root));
  removeFrom(userSettingsFile());
}

function writeHookScript(): void {
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(hookScriptPath(), HOOK_SCRIPT_SOURCE, { mode: 0o755 });
}

/**
 * If hooks point at the shared script but it's missing or outdated (a cleanup, an extension update),
 * write the current one back. Returns true if it was written.
 */
export function repairHookScript(root?: string): boolean {
  const { pre, post } = hooksAnywhere(root);
  if (!pre && !post) return false;
  const file = hookScriptPath();
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === HOOK_SCRIPT_SOURCE) return false;
  writeHookScript();
  return true;
}

function removeFrom(file: string): void {
  let current: ClaudeSettings;
  try {
    current = readSettings(file);
  } catch {
    return; // leave an unreadable file alone
  }
  const { pre, post, closers } = ourHooks(current);
  if (!pre && !post && !closers) return;
  writeAtomically(file, withoutHooks(current));
}

function readSettings(file: string): ClaudeSettings {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8');
  return text.trim() === '' ? {} : (JSON.parse(text) as ClaudeSettings);
}

function writeAtomically(file: string, settings: ClaudeSettings): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

/** Append `pattern` to `.git/info/exclude`: local to this clone, so .gitignore stays untouched. */
function excludeFromGit(root: string, pattern: string): void {
  if (!fs.existsSync(path.join(root, '.git'))) return; // not a checkout, or .git is a worktree file
  try {
    const info = path.join(root, '.git', 'info');
    fs.mkdirSync(info, { recursive: true });
    const exclude = path.join(info, 'exclude');
    const text = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
    if (text.split(/\r?\n/).includes(pattern)) return;
    fs.appendFileSync(exclude, `${text && !text.endsWith('\n') ? '\n' : ''}${pattern}\n`);
  } catch {
    /* best effort */
  }
}
