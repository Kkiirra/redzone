/** Adds and removes our hooks in a Claude Code settings object, leaving the rest alone. No file access. */

import { hookScriptPath } from './hook-script';

type HookEntry = { type?: string; command?: string };
type HookGroup = { matcher?: string; hooks?: HookEntry[] };
export type ClaudeSettings = { hooks?: Record<string, HookGroup[]> } & Record<string, unknown>;

/** Marks our hook commands in a settings file. */
export const HOOK_MARKER = '.redzone/hook.js';
const MATCHER = 'Edit|Write|MultiEdit|NotebookEdit|Bash|mcp__.*';

type Phase = 'pre' | 'post' | 'end';

/**
 * The hook command. Only POSIX shells expand `$HOME`, and on Windows the hook may run in Git Bash, cmd
 * or PowerShell, so there we write the absolute path (forward slashes work in all three).
 */
export const commandFor = (phase: Phase, windows = process.platform === 'win32', script = hookScriptPath()) =>
  windows ? `node "${script.replace(/\\/g, '/')}" ${phase}` : `node "$HOME/${HOOK_MARKER}" ${phase}`;
const isOurs = (h: HookEntry) => typeof h.command === 'string' && h.command.includes(HOOK_MARKER);

interface HookSpec {
  event: string;
  /** What the script records (see AgentEvent.ev). */
  phase: Phase;
  /** Fires per tool call, so limited to the tools we watch. Stop and Interrupt have no tool. */
  perTool: boolean;
}

/** These two open and close a tool call's window. */
const START: HookSpec = { event: 'PreToolUse', phase: 'pre', perTool: true };
const END: HookSpec = { event: 'PostToolUse', phase: 'post', perTool: true };
/**
 * These close a window when PostToolUse never comes: a failed call sends PostToolUseFailure, and an
 * interrupt or the end of the turn sends Interrupt / Stop, which close every open call of the session.
 * Added after the first release, so older installs may lack them.
 */
const CLOSERS: readonly HookSpec[] = [
  { event: 'PostToolUseFailure', phase: 'post', perTool: true },
  { event: 'Interrupt', phase: 'end', perTool: false },
  { event: 'Stop', phase: 'end', perTool: false },
];

/** Settings with all our hooks added. Safe to repeat. */
export function withHooks(settings: ClaudeSettings): ClaudeSettings {
  const out: ClaudeSettings = { ...settings, hooks: { ...(settings.hooks ?? {}) } };
  for (const { event, phase, perTool } of [START, END, ...CLOSERS]) {
    // rewrite our entries to the current command, which fixes older installs
    const groups = (out.hooks![event] ?? []).map((g) =>
      g.hooks?.some(isOurs) ? { ...g, hooks: g.hooks.map((h) => (isOurs(h) ? { ...h, command: commandFor(phase) } : h)) } : g,
    );
    if (!groups.some((g) => g.hooks?.some(isOurs))) {
      groups.push({ ...(perTool ? { matcher: MATCHER } : {}), hooks: [{ type: 'command', command: commandFor(phase) }] });
    }
    out.hooks![event] = groups;
  }
  return out;
}

/** Settings without our hooks. Event keys (and `hooks`) left empty are dropped. */
export function withoutHooks(settings: ClaudeSettings): ClaudeSettings {
  if (!settings.hooks) return settings;
  const hooks: NonNullable<ClaudeSettings['hooks']> = {};
  for (const [event, groups] of Object.entries(settings.hooks)) {
    const kept = groups
      .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !isOurs(h)) }))
      .filter((g) => g.hooks.length > 0);
    if (kept.length) hooks[event] = kept;
  }
  const out: ClaudeSettings = { ...settings };
  if (Object.keys(hooks).length) out.hooks = hooks;
  else delete out.hooks;
  return out;
}

export interface OurHooks {
  pre: boolean;
  post: boolean;
  /** All of PostToolUseFailure, Interrupt and Stop. */
  closers: boolean;
}

export const NO_HOOKS: OurHooks = { pre: false, post: false, closers: false };

/** Which of our hooks these settings have. */
export function ourHooks(settings: ClaudeSettings): OurHooks {
  const has = ({ event }: HookSpec) => (settings.hooks?.[event] ?? []).some((g) => g.hooks?.some(isOurs));
  return { pre: has(START), post: has(END), closers: CLOSERS.every(has) };
}
