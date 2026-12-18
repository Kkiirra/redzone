import * as fs from 'fs';
import * as path from 'path';
import { AgentEvent, AttributionPolicy, Verdict } from '../core/attribution';
import { findGitDir } from '../utils/git';
import { toRelative } from '../utils/path-utils';

interface Window {
  /** The file this tool call may touch; undefined means any (Bash, MCP, ...). */
  rel?: string;
  key: string;
  /** The agent session of the call (the hook's session_id). */
  sid?: string;
  tool?: string;
  start: number;
  end?: number;
}

// The write happens between "pre" and "post", so the slack only covers timestamp granularity.
// Keep it small, or your own save right after a tool call would count.
const BEFORE_SLACK_MS = 250;
const AFTER_SLACK_MS = 250;
const MAX_OPEN_MS = 30 * 60 * 1000; // a call that never reported "post" (a crash) stops counting
// Edit / Write finish in moments. If the end never came (older setup without the Stop / Interrupt
// hooks), they shouldn't claim the file for long.
const FILE_MAX_OPEN_MS = 60 * 1000;
const MAX_WINDOWS = 3000;
const USER_SAVE_TOLERANCE_MS = 2500;
const LOST_PRE_FILE_MS = 1500;
const LOST_PRE_ANY_MS = 10000;
/** For this long after a branch switch, a change no tool call claims is git's. */
const BRANCH_SWITCH_MS = 5000;
/** Tools that name the one file they write. Anything else may touch any file. */
const FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/**
 * Attribution by time window: a change is the agent's if the file was written while a tool call that
 * may touch it was running. Everything else (your typing, format-on-save, prettier, ...) is "other".
 */
export class AgentActivity implements AttributionPolicy {
  private root?: string;
  private windows: Window[] = [];
  eventsSeen = 0;
  /** Events already applied. Pruning the log can make the tail deliver a line twice. */
  private seen = new Set<string>();
  private userSaves = new Map<string, number>();
  private branchSwitchedAt?: number;
  private gitDir?: string;

  constructor(
    /** How long a change with no matching call stays "unknown", since hook events may still be on the way. */
    private readonly graceMs = 2000,
    private readonly now: () => number = Date.now,
  ) {}

  reset(root: string): void {
    this.root = root;
    this.gitDir = findGitDir(root);
    this.windows = [];
    this.seen.clear();
    this.userSaves.clear();
    this.branchSwitchedAt = undefined;
    this.eventsSeen = 0;
  }

  ingest(e: AgentEvent): void {
    const root = this.root;
    if (!root) return;
    if (e.cwd && !within(root, e.cwd) && !within(e.cwd, root)) return; // another project
    if (e.ev === 'end') return this.endSession(e); // names no file

    let rel: string | undefined;
    if (e.file) {
      rel = toRelative(root, e.file);
      if (rel === undefined && FILE_TOOLS.has(e.tool ?? '')) return; // file tool outside this workspace
    }
    const id = `${e.t}|${e.ev}|${e.id ?? ''}|${e.tool ?? ''}|${e.file ?? ''}|${e.sid ?? ''}`;
    if (this.seen.has(id)) return;
    this.seen.add(id);
    if (this.seen.size > 6000) this.seen = new Set([...this.seen].slice(-3000));
    this.eventsSeen++;
    const anyFile = !FILE_TOOLS.has(e.tool ?? '') || rel === undefined;
    const key = e.id || `${e.sid ?? ''}|${e.tool ?? ''}|${rel ?? '*'}`;

    if (e.ev === 'pre') {
      // same call reported twice (hook in two settings files): one window is enough
      if (e.id && this.windows.some((w) => w.key === key && w.end === undefined)) return;
      this.windows.push({ rel: anyFile ? undefined : rel, key, sid: e.sid ?? undefined, tool: e.tool, start: e.t });
    } else {
      const open = [...this.windows].reverse().find((w) => w.end === undefined && w.key === key);
      if (open) open.end = e.t;
      else if (e.id && this.windows.some((w) => w.key === key && w.end !== undefined)) return; // duplicate post
      else {
        // No "pre" (say, the PreToolUse hook is missing), so the start is unknown. A file tool writes
        // just before it reports back, so a short window will do. Bash / MCP may have run for a while,
        // so look further back, less precisely.
        const back = anyFile ? LOST_PRE_ANY_MS : LOST_PRE_FILE_MS;
        this.windows.push({ rel: anyFile ? undefined : rel, key, sid: e.sid ?? undefined, tool: e.tool, start: e.t - back, end: e.t });
      }
    }
    if (this.windows.length > MAX_WINDOWS) this.windows.splice(0, this.windows.length - MAX_WINDOWS);
  }

  /** The turn ended or was interrupted: no "post" is coming for open calls, so they're over. */
  private endSession(e: AgentEvent): void {
    this.eventsSeen++;
    for (const w of this.windows) {
      if (w.end === undefined && (!e.sid || !w.sid || w.sid === e.sid)) w.end = e.t;
    }
  }

  /** git holds .git/index.lock for as long as a checkout, merge or similar rewrites the working tree. */
  private gitBusy(): boolean {
    return this.gitDir !== undefined && fs.existsSync(path.join(this.gitDir, 'index.lock'));
  }

  noteBranchSwitch(): void {
    this.branchSwitchedAt = this.now();
  }

  noteUserSave(rel: string): void {
    this.userSaves.set(rel, this.now());
    if (this.userSaves.size > 300) this.userSaves.delete(this.userSaves.keys().next().value as string);
  }

  /** The window that claims a write of `rel` at `mtimeMs`: one naming this file first, then one that may touch any. */
  private claimedBy(rel: string, mtimeMs: number): Window | undefined {
    const inWindow = (w: Window) => covers(w, mtimeMs);
    return this.windows.find((w) => w.rel === rel && inWindow(w)) ?? this.windows.find((w) => w.rel === undefined && inWindow(w));
  }

  sessionOf(rel: string, mtimeMs: number): string | undefined {
    return this.claimedBy(rel, mtimeMs)?.sid;
  }

  explain(rel: string, mtimeMs: number): string | undefined {
    const w = this.claimedBy(rel, mtimeMs);
    if (!w) return undefined;
    const call = w.rel === undefined ? `a ${w.tool ?? 'tool'} call that may touch any file` : `a ${w.tool ?? 'tool'} call naming this file`;
    const open = w.end === undefined ? `still open, started ${Math.round((this.now() - w.start) / 1000)}s ago` : 'finished';
    return `${call} (${open}${w.sid ? `, session ${w.sid.slice(0, 8)}` : ''})`;
  }

  classify(rel: string, mtimeMs: number): Verdict {
    const now = this.now();
    const inWindow = (w: Window) => covers(w, mtimeMs);
    // 1. a tool call that names exactly this file
    if (this.windows.some((w) => w.rel === rel && inWindow(w))) return 'claude';
    // 2. you just saved it in an editor: yours, even with a Bash/MCP call running
    const saved = this.userSaves.get(rel);
    if (saved !== undefined && Math.abs(mtimeMs - saved) <= USER_SAVE_TOLERANCE_MS) return 'other';
    // 3. a tool call that may touch any file, unless git is mid-operation: a checkout rewrites files
    // while the Bash call that runs it is open, so wait until it is done (the branch switch then settles it)
    if (this.windows.some((w) => w.rel === undefined && inWindow(w))) return this.gitBusy() ? 'unknown' : 'claude';
    if (this.branchSwitchedAt !== undefined && now - this.branchSwitchedAt < BRANCH_SWITCH_MS) return 'other';
    return now - mtimeMs < this.graceMs ? 'unknown' : 'other';
  }
}

function covers(w: Window, mtimeMs: number): boolean {
  // still open: assume it's over by now
  const end = w.end ?? w.start + (w.rel === undefined ? MAX_OPEN_MS : FILE_MAX_OPEN_MS);
  return mtimeMs >= w.start - BEFORE_SLACK_MS && mtimeMs <= end + AFTER_SLACK_MS;
}

function within(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
