import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentActivity } from '../../src/agent/agent-activity';
import { EventTail, pruneEventLog } from '../../src/agent/event-tail';
import { HOOK_MARKER, ourHooks, withHooks, withoutHooks } from '../../src/agent/hook-settings';
import { DiffEngine } from '../../src/diff/diff-engine';
import { foldForeignChange, liveBaseline } from '../../src/diff/fold';
import { locateAgentHunks } from '../../src/diff/locate';
import { ReviewManager } from '../../src/core/review-manager';
import { DEFAULT_CONFIG } from '../../src/types/review-session';
import { agentOwnsEverything } from './helpers';

const ROOT = '/work/proj';

describe('AgentActivity (time-window attribution)', () => {
  const mk = (now = 100_000) => {
    let t = now;
    const a = new AgentActivity(2000, () => t);
    a.reset(ROOT);
    return { a, set: (v: number) => (t = v) };
  };

  it('attributes a write inside an Edit window to the agent, others to "other"', () => {
    const { a, set } = mk();
    a.ingest({ t: 10_000, ev: 'pre', tool: 'Edit', id: 'x1', cwd: ROOT, file: `${ROOT}/src/a.ts` });
    a.ingest({ t: 10_300, ev: 'post', tool: 'Edit', id: 'x1', cwd: ROOT, file: `${ROOT}/src/a.ts` });
    set(100_000);
    expect(a.classify('src/a.ts', 10_100)).toBe('claude');
    expect(a.classify('src/b.ts', 10_100)).toBe('other'); // file tool only covers its own file
    expect(a.classify('src/a.ts', 50_000)).toBe('other'); // later: you / prettier
    expect(a.classify('src/a.ts', 5_000)).toBe('other'); // before
  });

  it('says which agent session wrote a file: the call naming the file first, then a broad one', () => {
    const { a } = mk();
    a.ingest({ t: 10_000, ev: 'pre', tool: 'Bash', id: 'b1', cwd: ROOT, sid: 'sess-bash' });
    a.ingest({ t: 10_050, ev: 'pre', tool: 'Edit', id: 'e1', cwd: ROOT, sid: 'sess-edit', file: `${ROOT}/src/a.ts` });
    a.ingest({ t: 10_300, ev: 'post', tool: 'Edit', id: 'e1', cwd: ROOT, sid: 'sess-edit', file: `${ROOT}/src/a.ts` });
    a.ingest({ t: 10_400, ev: 'post', tool: 'Bash', id: 'b1', cwd: ROOT, sid: 'sess-bash' });
    expect(a.sessionOf('src/a.ts', 10_100)).toBe('sess-edit');
    expect(a.sessionOf('src/b.ts', 10_100)).toBe('sess-bash');
    expect(a.sessionOf('src/a.ts', 50_000)).toBeUndefined(); // no tool call at that time
  });

  it('a Bash window covers any file, including while still running', () => {
    const { a, set } = mk(20_000);
    a.ingest({ t: 10_000, ev: 'pre', tool: 'Bash', id: 'b1', cwd: ROOT });
    expect(a.classify('anything/x.py', 15_000)).toBe('claude'); // still open
    a.ingest({ t: 18_000, ev: 'post', tool: 'Bash', id: 'b1', cwd: ROOT });
    set(100_000);
    expect(a.classify('anything/x.py', 17_000)).toBe('claude');
    expect(a.classify('anything/x.py', 40_000)).toBe('other');
  });

  it('is "unknown" shortly after a write with no matching window, then "other"', () => {
    const { a, set } = mk(100_500);
    expect(a.classify('a.ts', 100_000)).toBe('unknown');
    set(103_000);
    expect(a.classify('a.ts', 100_000)).toBe('other');
  });

  it('ignores events from other projects and files outside the workspace', () => {
    const { a } = mk();
    a.ingest({ t: 10_000, ev: 'pre', tool: 'Bash', id: 'o', cwd: '/somewhere/else' });
    a.ingest({ t: 10_000, ev: 'pre', tool: 'Write', id: 'w', cwd: ROOT, file: '/etc/hosts' });
    expect(a.classify('a.ts', 10_500)).toBe('other');
  });

  it('a tool call that never reports "post" stops counting after 30 minutes', () => {
    const { a, set } = mk(10_000 + 40 * 60_000);
    a.ingest({ t: 10_000, ev: 'pre', tool: 'Bash', id: 'stuck', cwd: ROOT });
    set(10_000 + 40 * 60_000);
    expect(a.classify('a.ts', 10_000 + 35 * 60_000)).toBe('other');
    expect(a.classify('a.ts', 10_000 + 10 * 60_000)).toBe('claude');
  });

  it('copes with a lost "pre" event', () => {
    const { a } = mk();
    a.ingest({ t: 30_000, ev: 'post', tool: 'Write', id: 'z', cwd: ROOT, file: `${ROOT}/n.ts` });
    expect(a.classify('n.ts', 29_000)).toBe('claude');
  });
});

describe('foldForeignChange', () => {
  const base = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].join('\n') + '\n';
  it('absorbs a formatter change that is far from the agent edit', () => {
    const agent = base.replace('b\n', 'B-agent\n');
    const formatted = agent.replace('g\n', 'g;\n');
    const folded = foldForeignChange('f.ts', base, agent, formatted)!;
    expect(folded).toBe(base.replace('g\n', 'g;\n'));
  });

  it('leaves an edit INSIDE the agent edit alone: it stays part of that hunk', () => {
    const agent = base.replace('b\n', 'B-agent\n');
    const edited = agent.replace('B-agent\n', 'B-agent;\n');
    expect(foldForeignChange('f.ts', base, agent, edited)).toBe(base); // baseline untouched
  });

  it('anchors on less context when typing is right next to an agent edit', () => {
    const b = 'x\nx\nx\n';
    expect(foldForeignChange('f.ts', b, 'x\nx\nx\nagent\n', 'x\ny\nx\nagent\n')).toBe('x\ny\nx\n');
  });

  it('never changes the baseline for edits that overlap the agent\'s own lines', () => {
    const b = 'one\ntwo\nthree\n';
    expect(foldForeignChange('f.ts', b, 'one\nTWO\nthree\n', 'one\nTWO!\nthree\n')).toBe(b);
  });
});

describe('Claude hook settings', () => {
  it('adds our hooks idempotently without touching anything else', () => {
    const existing = {
      model: 'opus',
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-own-hook.sh' }] }] },
    };
    const once = withHooks(existing);
    expect(withHooks(once)).toEqual(once);
    expect(once.model).toBe('opus');
    expect(once.hooks!.PreToolUse).toHaveLength(2);
    expect(once.hooks!.PreToolUse![0].hooks![0].command).toBe('my-own-hook.sh');
    expect(once.hooks!.PostToolUse).toHaveLength(1);
    expect(once.hooks!.PostToolUseFailure).toHaveLength(1);
    expect(once.hooks!.PostToolUseFailure![0].hooks![0].command).toMatch(/hook\.js" post$/); // a failed call ends the window too
    for (const event of ['Interrupt', 'Stop']) {
      expect(once.hooks![event]).toHaveLength(1);
      expect(once.hooks![event]![0].matcher).toBeUndefined();
      expect(once.hooks![event]![0].hooks![0].command).toMatch(/hook\.js" end$/); // ends every open call of the session
    }
    expect(ourHooks(once)).toEqual({ pre: true, post: true, closers: true });
    expect(JSON.stringify(once)).toContain(HOOK_MARKER);
  });

  it('removes only our hooks, restoring the original settings', () => {
    const existing = {
      model: 'opus',
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-own-hook.sh' }] }] },
    };
    expect(withoutHooks(withHooks(existing))).toEqual(existing);
    expect(withoutHooks(withHooks({}))).toEqual({});
  });
});

describe('EventTail', () => {
  it('reads only new lines and survives partial writes and corrupt lines', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-'));
    const file = path.join(dir, 'events.jsonl');
    fs.writeFileSync(file, JSON.stringify({ t: 1, ev: 'pre', tool: 'old' }) + '\n');
    const got: string[] = [];
    const tail = new EventTail((e) => got.push(`${e.ev}:${e.tool}`), file, 10_000);
    tail.start(); // history ignored
    const line = JSON.stringify({ t: 2, ev: 'pre', tool: 'Edit' });
    fs.appendFileSync(file, line.slice(0, 10)); // partial line
    tail.poll();
    expect(got).toEqual([]);
    fs.appendFileSync(file, line.slice(10) + '\nnot json\n' + JSON.stringify({ t: 3, ev: 'post', tool: 'Edit' }) + '\n');
    tail.poll();
    expect(got).toEqual(['pre:Edit', 'post:Edit']);
    tail.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ---- end to end through ReviewManager ----------------------------------------------------------

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

async function setup(files: Record<string, string>, debounceMs = 5) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'attr-'));
  const root = path.join(base, 'ws');
  fs.mkdirSync(root, { recursive: true });
  const abs = (r: string) => path.join(root, r);
  const write = (r: string, c: string) => {
    fs.mkdirSync(path.dirname(abs(r)), { recursive: true });
    fs.writeFileSync(abs(r), c);
  };
  for (const [r, c] of Object.entries(files)) write(r, c);
  const activity = new AgentActivity(60);
  const manager = new ReviewManager({
    getConfig: () => ({ ...DEFAULT_CONFIG, debounceMs }),
    spillDir: path.join(base, 'spill'),
    attribution: activity,
    recheckMs: 120,
  });
  await manager.startSession(root);
  cleanup = () => {
    void manager.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  };
  const sync = async (...rels: string[]) => {
    rels.forEach((r) => manager.notifyPathEvent(abs(r)));
    await manager.flush();
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const agent = (tool: string, file?: string) => {
    const id = Math.random().toString(36);
    manager.ingestAgentEvent({ t: Date.now(), ev: 'pre', tool, id, cwd: root, file: file ? abs(file) : null });
    return () => manager.ingestAgentEvent({ t: Date.now(), ev: 'post', tool, id, cwd: root, file: file ? abs(file) : null });
  };
  return { root, manager, write, sync, sleep, agent, read: (r: string) => fs.readFileSync(abs(r), 'utf8') };
}

describe('review only what the agent changed', () => {
  it('lists an edit made during an agent Edit call', async () => {
    const t = await setup({ 'a.ts': 'one\n' });
    const done = t.agent('Edit', 'a.ts');
    t.write('a.ts', 'two\n');
    done();
    await t.sync('a.ts');
    expect(t.manager.getEntry('a.ts')?.status).toBe('modified');
  });

  it('does NOT list your own edit / a formatter run, and adopts it as baseline', async () => {
    const t = await setup({ 'a.ts': 'one\n' });
    await t.sleep(80); // beyond the "unknown" grace
    t.write('a.ts', 'one\nmy typing\n');
    await t.sync('a.ts');
    await t.sleep(250); // recheck timer judges it "other"
    expect(t.manager.getEntry('a.ts')).toBeUndefined();
    expect(await t.manager.getBaselineText('a.ts')).toBe('one\nmy typing\n');
  });

  it('ignores a new/deleted file the agent did not touch', async () => {
    const t = await setup({ 'keep.ts': 'k\n' });
    await t.sleep(80);
    t.write('scratch.ts', 'mine\n');
    await t.sync('scratch.ts');
    await t.sleep(250);
    expect(t.manager.info().pending).toBe(0);
  });

  it('a deletion by the agent is listed even when it is processed after the tool call has ended', async () => {
    const t = await setup({ 'gone.py': 'x = 1\n' }, 600);
    await t.sleep(80);
    const done = t.agent('Bash');
    fs.rmSync(path.join(t.root, 'gone.py'));
    t.manager.notifyPathEvent(path.join(t.root, 'gone.py'));
    done();
    await t.sleep(1000); // the debounce fires long after the tool call (and its slack) is over
    expect(t.manager.getEntry('gone.py')?.status).toBe('deleted');
  });

  it('a deletion nobody explains is adopted after the grace period instead of waiting forever', async () => {
    const t = await setup({ 'gone.py': 'x = 1\n', 'keep.py': 'k\n' });
    await t.sleep(80);
    fs.rmSync(path.join(t.root, 'gone.py'));
    await t.sync('gone.py');
    await t.sleep(400);
    expect(t.manager.getEntry('gone.py')).toBeUndefined();
    expect(await t.manager.getBaselineText('gone.py')).toBe(''); // adopted: no original any more
  });

  it('a folder you copy is not listed, even though the copy keeps the old modification time of the agent call', async () => {
    const t = await setup({ 'cfg/dev/a.yaml': 'a: 1\n' });
    const done = t.agent('Bash');
    await t.sleep(30);
    const insideCall = new Date();
    await t.sleep(30);
    done();
    await t.sleep(400); // the call, its slack and the grace period are over
    t.write('cfg/dev copy/a.yaml', 'a: 1\n');
    fs.utimesSync(path.join(t.root, 'cfg/dev copy/a.yaml'), insideCall, insideCall); // what cp -p / Finder do
    await t.sync('cfg/dev copy');
    await t.sleep(300);
    expect(t.manager.getEntry('cfg/dev copy/a.yaml')).toBeUndefined();
    expect(t.manager.info().pending).toBe(0);
  });

  it('a folder you copy and then rename leaves nothing in the review', async () => {
    const t = await setup({ 'cfg/dev/a.yaml': 'a: 1\n', 'cfg/dev/b/c.yaml': 'c: 1\n' });
    const done = t.agent('Bash');
    await t.sleep(30);
    const insideCall = new Date();
    await t.sleep(30);
    done();
    await t.sleep(400);
    for (const f of ['a.yaml', 'b/c.yaml']) {
      t.write(`cfg/dev copy/${f}`, 'x: 1\n');
      fs.utimesSync(path.join(t.root, 'cfg/dev copy', f), insideCall, insideCall);
    }
    await t.sync('cfg/dev copy');
    fs.renameSync(path.join(t.root, 'cfg/dev copy'), path.join(t.root, 'cfg/prod'));
    await t.sync('cfg/dev copy', 'cfg/prod');
    await t.sleep(300);
    expect(t.manager.info().pending).toBe(0);
  });

  it('a new file the agent really writes is still listed', async () => {
    const t = await setup({ 'keep.ts': 'k\n' });
    const done = t.agent('Write', 'cfg/new.yaml');
    t.write('cfg/new.yaml', 'n: 1\n');
    done();
    await t.sync('cfg/new.yaml');
    expect(t.manager.getEntry('cfg/new.yaml')?.status).toBe('added');
  });

  it('adopting a change as the baseline notifies listeners, so an open diff refreshes its original side', async () => {
    const t = await setup({ 'a.ts': 'one\n' });
    await t.sleep(80);
    const seen: string[] = [];
    t.manager.onDidChange((e) => seen.push(...e.paths));
    t.write('a.ts', 'two\n'); // e.g. a branch switch: nobody's change, and the file has no pending entry
    await t.sync('a.ts');
    await t.sleep(300);
    expect(t.manager.getEntry('a.ts')).toBeUndefined();
    expect(await t.manager.getBaselineText('a.ts')).toBe('two\n');
    expect(seen).toContain('a.ts');
  });

  it('a Bash call (e.g. the agent runs ruff) is attributed to the agent', async () => {
    const t = await setup({ 'x.py': 'import  os\n' });
    const done = t.agent('Bash');
    t.write('x.py', 'import os\n');
    done();
    await t.sync('x.py');
    expect(t.manager.getEntry('x.py')).toBeDefined();
  });

  it('prettier after an agent edit leaves only the agent hunks in the review', async () => {
    const lines = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].join('\n') + '\n';
    const t = await setup({ 'f.ts': lines });
    const done = t.agent('Edit', 'f.ts');
    const agentVersion = lines.replace('b\n', 'B-agent\n');
    t.write('f.ts', agentVersion);
    done();
    await t.sync('f.ts');
    expect(t.manager.getEntry('f.ts')!.diff.hunks).toHaveLength(1);

    await t.sleep(320);
    t.write('f.ts', agentVersion.replace('g\n', 'g;\n')); // formatter on save
    await t.sync('f.ts');
    await t.sleep(250);
    const hunks = t.manager.getEntry('f.ts')!.diff.hunks;
    expect(hunks).toHaveLength(1);
    expect(hunks[0]).toMatchObject({ originalText: 'b\n', proposedText: 'B-agent\n' });
    // rejecting restores the original but keeps the formatter's change
    await t.manager.rejectFile('f.ts');
    expect(t.read('f.ts')).toBe(lines.replace('g\n', 'g;\n'));
  });

  it('shows the combined diff when the foreign change cannot be separated safely', async () => {
    const lines = ['a', 'b', 'c', 'd'].join('\n') + '\n';
    const t = await setup({ 'f.ts': lines });
    const done = t.agent('Edit', 'f.ts');
    t.write('f.ts', lines.replace('b\n', 'B\n'));
    done();
    await t.sync('f.ts');
    await t.sleep(320);
    t.write('f.ts', lines.replace('b\n', 'B;\n')); // touches the agent's own line
    await t.sync('f.ts');
    await t.sleep(250);
    expect(t.manager.getEntry('f.ts')!.diff.hunks[0].proposedText).toBe('B;\n');
  });

  it('accepting agent changes still works and later foreign edits are absorbed', async () => {
    const t = await setup({ 'a.ts': 'one\n' });
    const done = t.agent('Write', 'a.ts');
    t.write('a.ts', 'two\n');
    done();
    await t.sync('a.ts');
    await t.manager.acceptFile('a.ts');
    await t.sleep(320);
    t.write('a.ts', 'two\nthree\n');
    await t.sync('a.ts');
    await t.sleep(250);
    expect(t.manager.getEntry('a.ts')).toBeUndefined();
  });
});

describe('the installed hook script (really executed)', () => {
  it('appends one compact JSON line per call, without file contents, and never fails', async () => {
    const { execFileSync, spawnSync } = await import('child_process');
    const { HOOK_SCRIPT_SOURCE } = await import('../../src/agent/hook-script');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hookhome-'));
    const script = path.join(home, 'hook.js');
    fs.writeFileSync(script, HOOK_SCRIPT_SOURCE);
    const input = JSON.stringify({
      hook_event_name: 'PostToolUse', tool_name: 'Write', tool_use_id: 'toolu_1', session_id: 's1', cwd: '/work/proj',
      tool_input: { file_path: '/work/proj/a.ts', content: 'SECRET FILE CONTENT' },
    });
    execFileSync('node', [script, 'post'], { input, env: { ...process.env, HOME: home } });
    const bad = spawnSync('node', [script, 'pre'], { input: 'not json', env: { ...process.env, HOME: home } });
    expect(bad.status).toBe(0); // garbage in must not break the agent
    const log = fs.readFileSync(path.join(home, '.redzone', 'events.jsonl'), 'utf8').trim().split('\n');
    expect(log).toHaveLength(1);
    const ev = JSON.parse(log[0]);
    expect(ev).toMatchObject({ ev: 'post', tool: 'Write', id: 'toolu_1', cwd: '/work/proj', sid: 's1', file: '/work/proj/a.ts' });
    expect(log[0]).not.toContain('SECRET');
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe('event log housekeeping', () => {
  it('prunes old and corrupt lines, keeps recent ones, and is a no-op when nothing is old', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-'));
    const file = path.join(dir, 'events.jsonl');
    const now = 10_000_000;
    const line = (t: number, tool: string) => JSON.stringify({ t, ev: 'post', tool }) + '\n';
    fs.writeFileSync(file, line(now - 7_200_000, 'old1') + 'garbage\n' + line(now - 3_000_000, 'recent') + line(now - 10, 'newest'));
    expect(pruneEventLog(3_600_000, file, now)).toBeGreaterThan(0);
    expect(fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l).tool)).toEqual(['recent', 'newest']);
    expect(pruneEventLog(3_600_000, file, now)).toBe(0);
    fs.writeFileSync(file, line(now - 9_000_000, 'x'));
    pruneEventLog(3_600_000, file, now);
    expect(fs.readFileSync(file, 'utf8')).toBe('');
    expect(pruneEventLog(3_600_000, path.join(dir, 'missing.jsonl'), now)).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a tail that re-reads lines after the log was rewritten does not create duplicate windows', () => {
    const a = new AgentActivity(2000, () => 100_000);
    a.reset(ROOT);
    const pre = { t: 10_000, ev: 'pre' as const, tool: 'Bash', id: 'd1', cwd: ROOT };
    const post = { t: 10_500, ev: 'post' as const, tool: 'Bash', id: 'd1', cwd: ROOT };
    a.ingest(pre); a.ingest(post);
    a.ingest(pre); a.ingest(post); // delivered again after a prune in another window
    expect(a.eventsSeen).toBe(2);
    expect(a.classify('x.ts', 50_000)).toBe('other'); // no stuck "open" duplicate window
  });
});

describe('windows that never got their "post"', () => {
  it('an Interrupt / Stop event closes the open calls of that session only', () => {
    const a = new AgentActivity(2000, () => 100_000);
    a.reset(ROOT);
    a.ingest({ t: 50_000, ev: 'pre', tool: 'Edit', id: 'e', cwd: ROOT, sid: 's1', file: `${ROOT}/src/a.ts` }); // denied: no post
    a.ingest({ t: 50_000, ev: 'pre', tool: 'Bash', id: 'b', cwd: ROOT, sid: 's2' }); // another session, still running
    expect(a.classify('src/a.ts', 60_000)).toBe('claude');
    a.ingest({ t: 55_000, ev: 'end', cwd: ROOT, sid: 's1' });
    expect(a.classify('src/a.ts', 60_000)).toBe('claude'); // s2's Bash may still touch it
    expect(a.classify('src/b.ts', 54_000)).toBe('claude'); // before the end: still the agent's
    a.ingest({ t: 56_000, ev: 'end', cwd: ROOT, sid: 's2' });
    expect(a.classify('src/a.ts', 60_000)).toBe('other');
  });

  it('a file tool that never reports its end stops claiming the file after a minute', () => {
    const a = new AgentActivity(2000, () => 500_000);
    a.reset(ROOT);
    a.ingest({ t: 100_000, ev: 'pre', tool: 'Edit', id: 'e', cwd: ROOT, file: `${ROOT}/src/a.ts` });
    expect(a.classify('src/a.ts', 150_000)).toBe('claude');
    expect(a.classify('src/a.ts', 170_000)).toBe('other');
  });
});

describe('your own saves are absorbed immediately', () => {
  it('a save you made is "other" at once (no "unknown" waiting period), a Bash window does not claim it', () => {
    const a = new AgentActivity(2000, () => 100_000);
    a.reset(ROOT);
    a.ingest({ t: 99_000, ev: 'pre', tool: 'Bash', id: 'b', cwd: ROOT }); // long-running command, still open
    expect(a.classify('src/a.ts', 99_900)).toBe('claude');
    a.noteUserSave('src/a.ts');
    expect(a.classify('src/a.ts', 99_900)).toBe('other');
    expect(a.classify('src/other.ts', 99_900)).toBe('claude'); // other files stay attributed to the command
  });

  it('but never overrides a tool call that names exactly that file', () => {
    const a = new AgentActivity(2000, () => 100_000);
    a.reset(ROOT);
    a.ingest({ t: 99_000, ev: 'pre', tool: 'Edit', id: 'e', cwd: ROOT, file: `${ROOT}/src/a.ts` });
    a.noteUserSave('src/a.ts');
    expect(a.classify('src/a.ts', 99_500)).toBe('claude');
  });

  it('end to end: typing into a file with pending Claude changes disappears on save without waiting', async () => {
    const t = await setup({ 'f.ts': ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].join('\n') + '\n' });
    const orig = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].join('\n') + '\n';
    const done = t.agent('Edit', 'f.ts');
    const agent = orig.replace('b\n', 'B-agent\n');
    t.write('f.ts', agent);
    done();
    await t.sync('f.ts');
    await t.sleep(320);

    t.manager.noteUserSave('f.ts'); // what the editor integration does on save
    t.write('f.ts', agent.replace('g\n', 'g;\n'));
    await t.sync('f.ts'); // no extra sleeping: must already be folded
    const hunks = t.manager.getEntry('f.ts')!.diff.hunks;
    expect(hunks).toHaveLength(1);
    expect(hunks[0]).toMatchObject({ originalText: 'b\n', proposedText: 'B-agent\n' });
  });
});

describe('explaining an attribution (for the log)', () => {
  it('names the call that claims a write, and says nothing when none does', () => {
    const a = new AgentActivity(2000, () => 100_000);
    a.reset(ROOT);
    a.ingest({ t: 40_000, ev: 'pre', tool: 'Bash', id: 'b', cwd: ROOT, sid: 'abcdef123456' });
    a.ingest({ t: 90_000, ev: 'pre', tool: 'Edit', id: 'e', cwd: ROOT, file: `${ROOT}/src/a.ts` });
    expect(a.explain('src/a.ts', 90_100)).toBe('a Edit call naming this file (still open, started 10s ago)');
    expect(a.explain('src/b.ts', 90_100)).toBe('a Bash call that may touch any file (still open, started 60s ago, session abcdef12)');
    expect(a.explain('src/b.ts', 10_000)).toBeUndefined();
  });
});

describe('a save whose editor event comes after the file event', () => {
  const base = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].join('\n') + '\n';

  it('a reviewed file saved while a Bash call runs is not left listed as the agent\'s', async () => {
    const t = await setup({ 'f.tf': base });
    t.agent('Bash'); // a long terraform run, still open
    t.write('f.tf', base + '# my comment\n');
    await t.sync('f.tf'); // the file event wins the race: listed at once
    expect(t.manager.getEntry('f.tf')?.status).toBe('modified');

    t.manager.noteUserSave('f.tf'); // the editor's save event arrives late
    await t.manager.reconsiderUserSave('f.tf');
    expect(t.manager.getEntry('f.tf')).toBeUndefined();
    expect(await t.manager.getBaselineText('f.tf')).toBe(base + '# my comment\n');
  });

  it('with the agent\'s changes pending, only your edit is taken out', async () => {
    const t = await setup({ 'f.ts': base });
    const done = t.agent('Edit', 'f.ts');
    const agent = base.replace('b\n', 'B-agent\n');
    t.write('f.ts', agent);
    done();
    await t.sync('f.ts');
    await t.sleep(320); // beyond the finished Edit's window
    t.agent('Bash');
    t.write('f.ts', agent.replace('g\n', 'g;\n'));
    await t.sync('f.ts'); // folded into the agent's hunk list as if the Bash call had done it
    t.manager.noteUserSave('f.ts');
    await t.manager.reconsiderUserSave('f.ts');

    const hunks = t.manager.getEntry('f.ts')!.diff.hunks;
    expect(hunks).toHaveLength(1);
    expect(hunks[0]).toMatchObject({ originalText: 'b\n', proposedText: 'B-agent\n' });
  });

  it('a write the agent made stays listed when you saved nothing', async () => {
    const t = await setup({ 'f.tf': base });
    t.agent('Bash');
    t.write('f.tf', base + 'by the agent\n');
    await t.sync('f.tf');
    await t.manager.reconsiderUserSave('f.tf');
    expect(t.manager.getEntry('f.tf')?.status).toBe('modified');
  });
});

describe('liveBaseline (diff left side while you type)', () => {
  const base = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].join('\n') + '\n';
  const saved = base.replace('b\n', 'B-agent\n');

  it('folds unsaved typing away from the agent hunks', () => {
    const typed = saved.replace('g\n', 'g my typing\n');
    expect(liveBaseline('f.ts', base, saved, typed)).toBe(base.replace('g\n', 'g my typing\n'));
  });

  it('is the plain baseline when nothing was typed, or typing overlaps the agent edit', () => {
    expect(liveBaseline('f.ts', base, saved, saved)).toBe(base);
    expect(liveBaseline('f.ts', base, saved, saved.replace('B-agent\n', 'B-agent!\n'))).toBe(base);
  });

  it('handles CRLF buffers', () => {
    const typed = saved.replace('g\n', 'g x\n').replace(/\n/g, '\r\n');
    expect(liveBaseline('f.ts', base, saved, typed)).toBe(base.replace('g\n', 'g x\n'));
  });
});

describe('locateAgentHunks (Accept / Reject positions while you type)', () => {
  const engine = new DiffEngine();
  const base = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].join('\n') + '\n';
  const saved = base.replace('b\n', 'B-agent\n').replace('i\n', 'I-agent\n');
  const model = engine.compute('f.ts', base, saved).hunks;

  it('keeps the agent hunks, moved to where they are in the buffer, with the model ids', () => {
    const typed = 'my first line\nmy second line\n' + saved; // 2 lines typed at the top
    const live = locateAgentHunks('f.ts', model, base, saved, typed)!;
    expect(live.map((h) => h.id)).toEqual(model.map((h) => h.id));
    expect(live.map((h) => h.newStart)).toEqual([model[0].newStart + 2, model[1].newStart + 2]);
  });

  it('is identical to the model when nothing was typed', () => {
    const live = locateAgentHunks('f.ts', model, base, saved, saved)!;
    expect(live.map((h) => h.newStart)).toEqual(model.map((h) => h.newStart));
  });

  it('handles CRLF buffers and typing in the middle', () => {
    const typed = saved.replace('e\n', 'e typed\n').replace(/\n/g, '\r\n');
    const live = locateAgentHunks('f.ts', model, base, saved, typed)!;
    expect(live).toHaveLength(2);
    expect(live[0].newStart).toBe(model[0].newStart);
  });

  it('keeps the buttons (same ids) when you edit inside an agent hunk', () => {
    const live = locateAgentHunks('f.ts', model, base, saved, saved.replace('B-agent\n', 'B-agent!\n'))!;
    expect(live.map((h) => h.id)).toEqual(model.map((h) => h.id));
    expect(live[0].newStart).toBe(model[0].newStart);
  });
});

describe('editing near and inside agent changes (three-way fold)', () => {
  const eng = new DiffEngine();
  /** What stays highlighted after folding your edit: diff(folded baseline, your text). */
  const highlighted = (baseline: string, agent: string, typed: string) => {
    const folded = foldForeignChange('f.ts', baseline, agent, typed);
    return eng.compute('f.ts', folded, typed).hunks.map((h) => `${JSON.stringify(h.originalText)}->${JSON.stringify(h.proposedText)}`);
  };

  it('deleting a BLANK line two lines below an agent removal highlights only the agent removal', () => {
    // blank lines and braces are what made the old text search ambiguous
    const base = ['def f():', '    a = 1', '    b = 2', '', '    c = 3', '', '    return c', ''].join('\n');
    const agent = base.replace('    a = 1\n    b = 2\n', ''); // agent removes 2 lines
    const typed = agent.replace('    c = 3\n\n', '    c = 3\n'); // you delete the blank line after c = 3
    expect(highlighted(base, agent, typed)).toEqual([JSON.stringify('    a = 1\n    b = 2\n') + '->' + JSON.stringify('')]);
  });

  it('deleting a line directly adjacent to an agent removal is yours, not part of it', () => {
    const base = ['a', 'b', 'c', 'd', 'e'].join('\n') + '\n';
    const agent = base.replace('b\n', ''); // agent removes b
    const typed = agent.replace('c\n', ''); // you remove c, touching the spot
    expect(highlighted(base, agent, typed)).toEqual([JSON.stringify('b\n') + '->' + JSON.stringify('')]);
  });

  it('adding lines above an agent hunk shifts it without highlighting your lines', () => {
    const base = ['a', 'b', 'c', 'd'].join('\n') + '\n';
    const agent = base.replace('c\n', 'C-agent\n');
    const typed = 'new1\n\nnew2\n' + agent;
    expect(highlighted(base, agent, typed)).toEqual([JSON.stringify('c\n') + '->' + JSON.stringify('C-agent\n')]);
  });

  it('editing a line the agent ADDED keeps it one pending hunk with your version of the text', () => {
    const base = ['a', 'b', 'c'].join('\n') + '\n';
    const agent = base.replace('b\n', 'b\nnew line 1\nnew line 2\n');
    const typed = agent.replace('new line 1', 'new line 1 (edited)');
    expect(highlighted(base, agent, typed)).toEqual(['""->' + JSON.stringify('new line 1 (edited)\nnew line 2\n')]);
  });

  it('deleting a line the agent added shrinks the hunk; deleting all of them clears it', () => {
    const base = ['a', 'b'].join('\n') + '\n';
    const agent = 'a\nx\ny\nb\n';
    expect(highlighted(base, agent, 'a\ny\nb\n')).toEqual(['""->' + JSON.stringify('y\n')]);
    expect(highlighted(base, agent, 'a\nb\n')).toEqual([]);
  });

  it('several independent edits around two agent hunks all fold correctly', () => {
    const base = ['1', '2', '3', '4', '5', '6', '7', '8', '9'].join('\n') + '\n';
    const agent = base.replace('2\n', 'two\n').replace('8\n', 'eight\n');
    const typed = agent.replace('1\n', '1 mine\n').replace('5\n', '').replace('9\n', '9 mine\n');
    expect(highlighted(base, agent, typed)).toEqual([
      JSON.stringify('2\n') + '->' + JSON.stringify('two\n'),
      JSON.stringify('8\n') + '->' + JSON.stringify('eight\n'),
    ]);
  });
});

describe('Accept file takes what you see, including unsaved edits', () => {
  it('accepted baseline = the editor buffer, so lines you deleted do not come back', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-'));
    const root = path.join(base, 'ws');
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, 'a.ts');
    fs.writeFileSync(file, 'one\ntwo\nthree\n');
    let buffer: string | undefined;
    const manager = new ReviewManager({
      getConfig: () => ({ ...DEFAULT_CONFIG, debounceMs: 5 }),
      spillDir: path.join(base, 'spill'),
      attribution: agentOwnsEverything(),
      hooks: { getUnsavedContent: () => buffer },
    });
    await manager.startSession(root);
    fs.writeFileSync(file, 'one\ntwo\nthree\nagent added\n'); // the agent edits
    manager.notifyPathEvent(file);
    await manager.flush();
    buffer = 'one\nthree\nagent added\n'; // you delete "two" in the editor, unsaved
    await manager.acceptFile('a.ts');
    expect(await manager.getBaselineText('a.ts')).toBe('one\nthree\nagent added\n');
    expect(manager.getEntry('a.ts')).toBeUndefined();
    // saving your buffer produces no change at all
    buffer = undefined;
    fs.writeFileSync(file, 'one\nthree\nagent added\n');
    manager.notifyPathEvent(file);
    await manager.flush();
    expect(manager.getEntry('a.ts')).toBeUndefined();
    await manager.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  });
});

describe('Reject of an agent deletion (regression: the line came back twice)', () => {
  it('re-inserting the exact deleted line at its spot is an edit of the agent change, not a new line', () => {
    const eng = new DiffEngine();
    const base = ['a', 'b', 'c'].join('\n') + '\n';
    const agent = 'a\nc\n'; // agent deleted b
    const restored = base; // b put back where it was
    const folded = foldForeignChange('f.ts', base, agent, restored);
    expect(folded).toBe(base); // no duplicate b in the baseline
    expect(eng.compute('f.ts', folded, restored).hunks).toEqual([]);
  });

  it('end to end: rejecting a deleted line restores it once and nothing stays pending', async () => {
    const t = await setup({ 'f.ts': 'a\nb\nc\n' });
    const done = t.agent('Edit', 'f.ts');
    t.write('f.ts', 'a\nc\n');
    done();
    await t.sync('f.ts');
    await t.sleep(320); // well after the agent call, like a real click
    const hunk = t.manager.getEntry('f.ts')!.diff.hunks[0];
    expect(await t.manager.rejectHunk('f.ts', hunk.id)).toEqual({ ok: true });
    await t.sync('f.ts');
    await t.sleep(400); // past any "unknown author" recheck
    expect(t.read('f.ts')).toBe('a\nb\nc\n');
    expect(await t.manager.getBaselineText('f.ts')).toBe('a\nb\nc\n');
    expect(t.manager.getEntry('f.ts')).toBeUndefined();
  });

  it('rejecting one of two hunks does not let our own write be folded as a foreign edit', async () => {
    const lines = ['1', '2', '3', '4', '5', '6', '7', '8'].join('\n') + '\n';
    const t = await setup({ 'f.ts': lines });
    const done = t.agent('Edit', 'f.ts');
    t.write('f.ts', lines.replace('2\n', '').replace('7\n', 'seven\n'));
    done();
    await t.sync('f.ts');
    await t.sleep(320);
    const del = t.manager.getEntry('f.ts')!.diff.hunks.find((h) => h.proposedText === '')!;
    await t.manager.rejectHunk('f.ts', del.id);
    await t.sync('f.ts');
    await t.sleep(400);
    expect(t.read('f.ts')).toBe(lines.replace('7\n', 'seven\n'));
    const left = t.manager.getEntry('f.ts')!.diff.hunks;
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ originalText: '7\n', proposedText: 'seven\n' });
  });
});

describe('Reject through the editor hook', () => {
  const run = async (handled: boolean) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ew-'));
    const root = path.join(base, 'ws');
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, 'a.ts');
    fs.writeFileSync(file, 'a\nb\nc\n');
    const calls: [string, string][] = [];
    const manager = new ReviewManager({
      getConfig: () => ({ ...DEFAULT_CONFIG, debounceMs: 5 }),
      spillDir: path.join(base, 'spill'),
      attribution: agentOwnsEverything(),
      hooks: {
        writeText: async (abs, oldText, newText) => {
          calls.push([oldText, newText]);
          if (!handled) return false;
          fs.writeFileSync(abs, newText); // what the editor path would end up saving
          return true;
        },
      },
    });
    await manager.startSession(root);
    fs.writeFileSync(file, 'a\nB\nc\nd\n');
    manager.notifyPathEvent(file);
    await manager.flush();
    return { manager, file, calls, done: async () => { await manager.dispose(); fs.rmSync(base, { recursive: true, force: true }); } };
  };

  it('hunk reject: hook gets (what the model saw, patched text); result is exact', async () => {
    const t = await run(true);
    const hunks = t.manager.getEntry('a.ts')!.diff.hunks;
    expect(await t.manager.rejectHunk('a.ts', hunks[0].id)).toEqual({ ok: true });
    expect(t.calls[0]).toEqual(['a\nB\nc\nd\n', 'a\nb\nc\nd\n']);
    expect(fs.readFileSync(t.file, 'utf8')).toBe('a\nb\nc\nd\n');
    expect(t.manager.getEntry('a.ts')!.diff.hunks).toHaveLength(1);
    await t.done();
  });

  it('file reject: hook gets (current, baseline)', async () => {
    const t = await run(true);
    expect(await t.manager.rejectFile('a.ts')).toEqual({ ok: true });
    expect(t.calls[0]).toEqual(['a\nB\nc\nd\n', 'a\nb\nc\n']);
    expect(fs.readFileSync(t.file, 'utf8')).toBe('a\nb\nc\n');
    expect(t.manager.getEntry('a.ts')).toBeUndefined();
    await t.done();
  });

  it('falls back to writing the file when the hook declines', async () => {
    const t = await run(false);
    expect(await t.manager.rejectFile('a.ts')).toEqual({ ok: true });
    expect(fs.readFileSync(t.file, 'utf8')).toBe('a\nb\nc\n');
    await t.done();
  });
});

describe('missing PreToolUse hook', () => {
  it('a file tool without "pre" only claims writes just before it reported back', () => {
    const a = new AgentActivity(2000, () => 100_000);
    a.reset(ROOT);
    a.ingest({ t: 50_000, ev: 'post', tool: 'Edit', id: 'e', cwd: ROOT, file: `${ROOT}/t.py` });
    expect(a.classify('t.py', 49_500)).toBe('claude');
    expect(a.classify('t.py', 45_000)).toBe('other'); // e.g. your ruff-on-save 5 s earlier
  });

  it('Bash without "pre" looks back further (its duration is unknown)', () => {
    const a = new AgentActivity(2000, () => 100_000);
    a.reset(ROOT);
    a.ingest({ t: 50_000, ev: 'post', tool: 'Bash', id: 'b', cwd: ROOT });
    expect(a.classify('x.py', 42_000)).toBe('claude');
    expect(a.classify('x.py', 30_000)).toBe('other');
  });

  it('detects which of our hooks are installed', async () => {
    const { ourHooks, withHooks } = await import('../../src/agent/hook-settings');
    const full = withHooks({});
    expect(ourHooks(full)).toEqual({ pre: true, post: true, closers: true });
    const postOnly = { hooks: { PostToolUse: full.hooks!.PostToolUse } };
    expect(ourHooks(postOnly)).toEqual({ pre: false, post: true, closers: false });
    expect(ourHooks(withHooks(postOnly))).toEqual({ pre: true, post: true, closers: true }); // reinstall repairs
  });
});

describe('installing the hooks (always against a temporary home directory)', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'hookhome-'));
    vi.stubEnv('HOME', home); // os.homedir() follows $HOME: the real ~/.claude and ~/.redzone are never touched
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const makeProject = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
    fs.mkdirSync(path.join(root, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git', 'info', 'exclude'), '# git ls-files --others --exclude-from=.git/info/exclude');
    return root;
  };

  it('installs both hooks into .claude/settings.local.json, keeps other settings, and excludes it from git', async () => {
    const { installProjectHooks, projectHooks, projectSettingsFile } = await import('../../src/agent/hook-installer');
    const root = makeProject();
    fs.mkdirSync(path.join(root, '.claude'));
    fs.writeFileSync(projectSettingsFile(root), JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }));

    installProjectHooks(root);
    installProjectHooks(root); // idempotent
    const written = JSON.parse(fs.readFileSync(projectSettingsFile(root), 'utf8'));
    expect(written.permissions).toEqual({ allow: ['Bash(ls)'] });
    expect(Object.keys(written.hooks).sort()).toEqual(['Interrupt', 'PostToolUse', 'PostToolUseFailure', 'PreToolUse', 'Stop']);
    expect(written.hooks.PreToolUse).toHaveLength(1);
    expect(written.hooks.PostToolUse).toHaveLength(1);
    expect(projectHooks(root)).toEqual({ pre: true, post: true, closers: true });
    const exclude = fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude.split('\n').filter((l) => l === '/.claude/settings.local.json')).toHaveLength(1);
    expect(fs.existsSync(path.join(home, '.redzone', 'hook.js'))).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('removing the hooks of one project keeps the shared script and leaves other settings alone', async () => {
    const { installProjectHooks, removeAllHooks, projectSettingsFile } = await import('../../src/agent/hook-installer');
    const root = makeProject();
    fs.mkdirSync(path.join(root, '.claude'));
    fs.writeFileSync(projectSettingsFile(root), JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }));
    installProjectHooks(root);

    removeAllHooks(root);
    expect(JSON.parse(fs.readFileSync(projectSettingsFile(root), 'utf8'))).toEqual({ permissions: { allow: ['Bash(ls)'] } });
    expect(fs.existsSync(path.join(home, '.redzone', 'hook.js'))).toBe(true); // other projects still use it
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('tops up an older install with the PostToolUseFailure hook, and removes it with the others', async () => {
    const { installProjectHooks, topUpProjectHooks, removeAllHooks, projectHooks, projectSettingsFile } = await import('../../src/agent/hook-installer');
    const root = makeProject();
    installProjectHooks(root);
    const file = projectSettingsFile(root);
    const old = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const e of ['PostToolUseFailure', 'Interrupt', 'Stop']) delete old.hooks[e]; // what 0.1.1 wrote
    fs.writeFileSync(file, JSON.stringify(old));
    expect(projectHooks(root)).toEqual({ pre: true, post: true, closers: false });

    expect(topUpProjectHooks(root)).toBe(true);
    expect(projectHooks(root)).toEqual({ pre: true, post: true, closers: true });
    expect(topUpProjectHooks(root)).toBe(false); // nothing left to add

    removeAllHooks(root);
    expect(projectHooks(root)).toEqual({ pre: false, post: false, closers: false });
    expect(topUpProjectHooks(root)).toBe(false); // never installs hooks the user does not have
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('puts a missing or outdated hook script back, but only when some hooks refer to it', async () => {
    const { installProjectHooks, repairHookScript } = await import('../../src/agent/hook-installer');
    const { HOOK_SCRIPT_SOURCE } = await import('../../src/agent/hook-script');
    const script = path.join(home, '.redzone', 'hook.js');
    const root = makeProject();

    expect(repairHookScript(root)).toBe(false); // no hooks configured: nothing to repair
    expect(fs.existsSync(script)).toBe(false);

    installProjectHooks(root);
    expect(repairHookScript(root)).toBe(false); // up to date
    fs.rmSync(script); // e.g. removed by a cleanup
    expect(repairHookScript(root)).toBe(true);
    expect(fs.readFileSync(script, 'utf8')).toBe(HOOK_SCRIPT_SOURCE);
    fs.writeFileSync(script, '// an older version');
    expect(repairHookScript(root)).toBe(true);
    expect(fs.readFileSync(script, 'utf8')).toBe(HOOK_SCRIPT_SOURCE);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('a call reported twice (user + project hook) yields one window', () => {
    const a = new AgentActivity(2000, () => 100_000);
    a.reset(ROOT);
    const pre = { ev: 'pre' as const, tool: 'Bash', id: 'dup', cwd: ROOT };
    a.ingest({ ...pre, t: 10_000 });
    a.ingest({ ...pre, t: 10_040 }); // second hook process, slightly later
    a.ingest({ t: 12_000, ev: 'post', tool: 'Bash', id: 'dup', cwd: ROOT });
    a.ingest({ t: 12_030, ev: 'post', tool: 'Bash', id: 'dup', cwd: ROOT });
    expect(a.classify('x.ts', 11_000)).toBe('claude');
    expect(a.classify('x.ts', 30_000)).toBe('other'); // no window left open
    expect(a.classify('x.ts', 3_000)).toBe('other'); // no lost-pre window from the duplicate post
  });
});

describe('hook command', () => {
  it('uses $HOME on POSIX and the absolute path with forward slashes on Windows', async () => {
    const { commandFor } = await import('../../src/agent/hook-settings');
    expect(commandFor('pre', false)).toBe('node "$HOME/.redzone/hook.js" pre');
    expect(commandFor('post', true, 'C:\\Users\\me\\.redzone\\hook.js')).toBe('node "C:/Users/me/.redzone/hook.js" post');
  });
});
