import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * The current git branch of the repository that contains `dir` ("main"), a short hash on a detached HEAD
 * ("a1b2c3d"), or undefined outside a repository. Reads .git/HEAD directly: no git process, no extension API.
 */
export function readGitBranch(dir: string): string | undefined {
  const gitDir = findGitDir(dir);
  if (!gitDir) return undefined;
  try {
    const text = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(text);
    if (ref) return ref[1];
    return /^[0-9a-f]{40,64}$/i.test(text) ? text.slice(0, 7) : undefined;
  } catch {
    return undefined;
  }
}

/** The git directory (the one with HEAD and logs/) of the repository containing `dir`, or undefined outside one. */
export function findGitDir(dir: string): string | undefined {
  let cur = path.resolve(dir);
  for (;;) {
    const dotGit = path.join(cur, '.git');
    try {
      const stat = fs.statSync(dotGit);
      if (stat.isDirectory()) return dotGit;
      const pointer = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (pointer) return path.resolve(cur, pointer[1].trim());
    } catch {
      /* no .git here */
    }
    const parent = path.dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

/**
 * Does a reflog line (".git/logs/HEAD") record a commit? Its message, after the tab, is "commit: …",
 * "commit (amend): …", "commit (initial): …" or "commit (merge): …"; checkout, pull, rebase etc. differ.
 */
export function isCommitReflogLine(line: string): boolean {
  const message = line.slice(line.indexOf('\t') + 1);
  return line.includes('\t') && /^commit( \([a-z-]+\))?:/.test(message);
}

/** When a reflog line was written, in ms since the epoch (git stores whole seconds), or undefined if it has no time. */
export function reflogLineTime(line: string): number | undefined {
  const m = /> (\d+) [+-]\d{4}\t/.exec(line);
  return m ? Number(m[1]) * 1000 : undefined;
}

/** A commit recorded in HEAD's reflog: the whole line, the commit's hash and when it was made (ms, or undefined). */
export interface ReflogCommit {
  line: string;
  hash: string;
  time: number | undefined;
}

/**
 * The commits at the end of HEAD's reflog, oldest first, that were recorded after `lastLine` (a line returned
 * earlier). Several commits made in quick succession arrive as one file change, so a caller must not assume
 * there is only one. Without `lastLine`, or when it has scrolled out of the part read, all commits in that part.
 */
export function commitsSince(gitDir: string, lastLine?: string): ReflogCommit[] {
  try {
    const file = path.join(gitDir, 'logs', 'HEAD');
    const size = fs.statSync(file).size;
    const length = Math.min(size, REFLOG_TAIL_BYTES);
    const fd = fs.openSync(file, 'r');
    let lines: string[];
    try {
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, size - length);
      lines = buffer.toString('utf8').split('\n');
      if (length < size) lines.shift(); // starts in the middle of a line
    } finally {
      fs.closeSync(fd);
    }
    const seen = lastLine === undefined ? -1 : lines.lastIndexOf(lastLine);
    return lines
      .slice(seen + 1)
      .filter(isCommitReflogLine)
      .map((line) => ({ line, hash: line.split(' ')[1], time: reflogLineTime(line) }));
  } catch {
    return [];
  }
}

const REFLOG_TAIL_BYTES = 64 * 1024;

/**
 * Paths (relative to `root`, POSIX) of the files a commit (`rev`, HEAD by default) touched, limited to `root`
 * and below. For a merge commit: the changes against its first parent. Rejects when git fails.
 */
export function filesInCommit(root: string, rev = 'HEAD'): Promise<string[]> {
  const args = ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', '-m', '--first-parent', '--relative', rev];
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout.split('\0').filter(Boolean));
    });
  });
}

const LS_TREE_CHUNK = 200;

/**
 * Of `paths` (relative to `root`, POSIX), the ones HEAD has no file for. Rejects when git fails, so
 * that "git could not tell" is never read as "not in HEAD".
 */
export async function pathsNotInHead(root: string, paths: string[]): Promise<string[]> {
  const inHead = new Set<string>();
  for (let i = 0; i < paths.length; i += LS_TREE_CHUNK) {
    const chunk = paths.slice(i, i + LS_TREE_CHUNK);
    const listed = await new Promise<string>((resolve, reject) => {
      execFile('git', ['ls-tree', '--name-only', '-z', 'HEAD', '--', ...chunk], { cwd: root, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      });
    });
    for (const p of listed.split('\0').filter(Boolean)) inHead.add(p);
  }
  return paths.filter((p) => !inHead.has(p));
}

/** A branch switch recorded in HEAD's reflog: the commits HEAD moved from and to. */
export interface Checkout {
  from: string;
  to: string;
}

/** How far back in HEAD's reflog a checkout still counts as "the switch that just happened". */
const CHECKOUT_LOOKBACK_LINES = 50;
const CHECKOUT_MAX_AGE_S = 600;

/**
 * The newest checkout (`git checkout`, `git switch`) in HEAD's reflog, or undefined if there is none lately.
 * Later lines (a commit, a reset) may follow it: one Bash call often does `checkout && add && commit`, and the
 * files the checkout rewrote are still the checkout's.
 */
export function lastCheckout(gitDir: string, nowMs: number = Date.now()): Checkout | undefined {
  try {
    const lines = fs.readFileSync(path.join(gitDir, 'logs', 'HEAD'), 'utf8').split('\n').filter(Boolean);
    for (const line of lines.slice(-CHECKOUT_LOOKBACK_LINES).reverse()) {
      // "<from> <to> Name <email> <unix seconds> <tz>\t<message>"
      const tab = line.indexOf('\t');
      if (tab < 0 || !line.slice(tab + 1).startsWith('checkout: moving from ')) continue;
      const seconds = Number(/ (\d+) [+-]\d{4}$/.exec(line.slice(0, tab))?.[1]);
      if (Number.isFinite(seconds) && nowMs / 1000 - seconds > CHECKOUT_MAX_AGE_S) return undefined;
      const [from, to] = line.split(' ');
      return from && to ? { from, to } : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * The text of `rel` (relative to `root`, POSIX) as `rev` has it; undefined when that commit has no such file
 * or git could not tell.
 */
export function blobText(root: string, rev: string, rel: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('git', ['show', `${rev}:./${rel}`], { cwd: root, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => resolve(error ? undefined : stdout));
  });
}
