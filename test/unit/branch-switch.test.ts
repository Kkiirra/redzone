import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentActivity } from '../../src/agent/agent-activity';
import { ReviewManager } from '../../src/core/review-manager';
import { DEFAULT_CONFIG } from '../../src/types/review-session';

/**
 * A `git checkout` rewrites files that neither you nor the agent edited. Until the attribution policy
 * decides ("unknown" during its grace period, then a re-check), the review model is out of step with
 * the disk: the baseline is the old branch, the file is the new one. An open editor shows that as a
 * green diff with no buttons and nothing in Pending, which vanishes once the change is adopted.
 */
let cleanup = () => {};
afterEach(() => cleanup());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function setup(files: Record<string, string>) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-'));
  const root = path.join(base, 'ws');
  fs.mkdirSync(root, { recursive: true });
  const abs = (r: string) => path.join(root, r);
  for (const [r, c] of Object.entries(files)) fs.writeFileSync(abs(r), c);
  const manager = new ReviewManager({
    getConfig: () => ({ ...DEFAULT_CONFIG, debounceMs: 5 }),
    spillDir: path.join(base, 'spill'),
    attribution: new AgentActivity(60),
    recheckMs: 120,
  });
  await manager.startSession(root);
  cleanup = () => {
    void manager.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  };
  const write = (r: string, c: string) => fs.writeFileSync(abs(r), c);
  const sync = async (...rels: string[]) => {
    rels.forEach((r) => manager.notifyPathEvent(abs(r)));
    await manager.flush();
  };
  const agentEdit = (file: string, content: string) => {
    const id = Math.random().toString(36);
    const ev = { tool: 'Edit', id, cwd: root, file: abs(file) };
    manager.ingestAgentEvent({ ...ev, t: Date.now(), ev: 'pre' });
    write(file, content);
    manager.ingestAgentEvent({ ...ev, t: Date.now(), ev: 'post' });
  };
  return { manager, write, sync, agentEdit };
}

describe('switching branches', () => {
  it('a file without pending changes: the baseline follows the checkout at once', async () => {
    const t = await setup({ 'b.ts': 'master\n' });
    await sleep(80); // the session is old enough that the checkout is not mistaken for an agent call
    t.write('b.ts', 'development\n'); // git checkout development
    await t.sync('b.ts');
    await t.manager.noteBranchSwitch(); // git writes .git/HEAD once the files are in place
    // right after the event is processed: baseline (left side of the diff) vs file (right side)
    expect(await t.manager.getBaselineText('b.ts')).toBe('development\n');
  });

  it('a file with pending agent changes: the entry does not keep describing the old branch', async () => {
    const t = await setup({ 'a.ts': 'one\ntwo\nthree\n' });
    t.agentEdit('a.ts', 'one\nTWO\nthree\n');
    await t.sync('a.ts');
    expect(t.manager.getEntry('a.ts')?.status).toBe('modified');
    await sleep(350); // past the 250 ms slack after the agent's call, or the checkout would count as the agent's

    t.write('a.ts', 'completely\ndifferent\ndevelopment\n'); // git checkout development
    await t.sync('a.ts');
    await t.manager.noteBranchSwitch();
    const entry = t.manager.getEntry('a.ts');
    // stale: an entry whose "current" text is not what is on disk (buttons cannot be placed in it)
    expect(entry?.diff.currentContent ?? 'completely\ndifferent\ndevelopment\n').toBe('completely\ndifferent\ndevelopment\n');
  });

  it('files rewritten after the switch was noticed (a long checkout) are settled at once too', async () => {
    const t = await setup({ 'b.ts': 'master\n' });
    await sleep(80);
    await t.manager.noteBranchSwitch();
    t.write('b.ts', 'development\n');
    await t.sync('b.ts');
    expect(await t.manager.getBaselineText('b.ts')).toBe('development\n');
    expect(t.manager.getEntry('b.ts')).toBeUndefined();
  });

  it('an agent edit right after the switch is still listed', async () => {
    const t = await setup({ 'b.ts': 'master\n' });
    await t.manager.noteBranchSwitch();
    t.agentEdit('b.ts', 'agent\n');
    await t.sync('b.ts');
    expect(t.manager.getEntry('b.ts')?.status).toBe('modified');
  });

  it('without the signal the model still settles after the re-check', async () => {
    const t = await setup({ 'b.ts': 'master\n' });
    await sleep(80);
    t.write('b.ts', 'development\n');
    await t.sync('b.ts');
    await sleep(400);
    expect(await t.manager.getBaselineText('b.ts')).toBe('development\n');
    expect(t.manager.getEntry('b.ts')).toBeUndefined();
  });
});

describe('a checkout during a Bash call', () => {
  it('is not listed as the agent\'s; the agent\'s own edit stays', async () => {
    const { execFileSync } = await import('child_process');
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bash-co-'));
    const root = path.join(base, 'ws');
    fs.mkdirSync(root, { recursive: true });
    const git = (...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: root, stdio: 'pipe' });
    git('init', '-q', '-b', 'master');
    fs.writeFileSync(path.join(root, 'mine.txt'), 'one\n');
    fs.writeFileSync(path.join(root, 'migr.txt'), 'master\n');
    git('add', '.');
    git('commit', '-q', '-m', 'master');
    git('checkout', '-q', '-b', 'development');
    fs.writeFileSync(path.join(root, 'migr.txt'), 'development\n');
    fs.writeFileSync(path.join(root, 'gone.txt'), 'only on development\n');
    git('add', '.');
    git('commit', '-q', '-m', 'dev');
    git('checkout', '-q', 'master');

    const manager = new ReviewManager({
      getConfig: () => ({ ...DEFAULT_CONFIG, debounceMs: 5 }),
      spillDir: path.join(base, 'spill'),
      attribution: new AgentActivity(60),
      recheckMs: 120,
    });
    cleanup = () => {
      void manager.dispose();
      fs.rmSync(base, { recursive: true, force: true });
    };
    await manager.startSession(root);
    await sleep(80);
    const ev = { tool: 'Bash', id: 'b1', cwd: root };
    manager.ingestAgentEvent({ ...ev, t: Date.now(), ev: 'pre' });
    fs.writeFileSync(path.join(root, 'mine.txt'), 'one\nagent\n'); // the script's own edit
    git('checkout', '-q', '-b', 'fix', 'development'); // carries it over, rewrites migr.txt, adds gone.txt
    for (const f of ['mine.txt', 'migr.txt', 'gone.txt']) manager.notifyPathEvent(path.join(root, f));
    await manager.flush();
    expect(manager.getEntry('migr.txt')).toBeDefined(); // listed for now: the Bash call is open
    await manager.noteBranchSwitch();
    expect(manager.getEntry('migr.txt')).toBeUndefined();
    expect(manager.getEntry('gone.txt')).toBeUndefined();
    expect(manager.getEntry('mine.txt')?.status).toBe('modified');
  });
});

describe('a checkout and a commit in one Bash call', () => {
  it('the commit after the checkout does not hide it: git\'s rewrites are still not the agent\'s', async () => {
    const { execFileSync } = await import('child_process');
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bash-co-'));
    const root = path.join(base, 'ws');
    fs.mkdirSync(root, { recursive: true });
    const git = (...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: root, stdio: 'pipe' });
    git('init', '-q', '-b', 'master');
    fs.writeFileSync(path.join(root, 'mine.txt'), 'one\n');
    fs.writeFileSync(path.join(root, 'migr.txt'), 'master\n');
    git('add', '.');
    git('commit', '-q', '-m', 'master');
    git('checkout', '-q', '-b', 'development');
    fs.writeFileSync(path.join(root, 'migr.txt'), 'development\n');
    fs.writeFileSync(path.join(root, 'gone.txt'), 'only on development\n');
    git('add', '.');
    git('commit', '-q', '-m', 'dev');
    git('checkout', '-q', 'master');

    const manager = new ReviewManager({
      getConfig: () => ({ ...DEFAULT_CONFIG, debounceMs: 5 }),
      spillDir: path.join(base, 'spill'),
      attribution: new AgentActivity(60),
      recheckMs: 120,
    });
    cleanup = () => {
      void manager.dispose();
      fs.rmSync(base, { recursive: true, force: true });
    };
    await manager.startSession(root);
    await sleep(80);
    const ev = { tool: 'Bash', id: 'b1', cwd: root };
    manager.ingestAgentEvent({ ...ev, t: Date.now(), ev: 'pre' });
    fs.writeFileSync(path.join(root, 'mine.txt'), 'one\nagent\n'); // the script's own edit
    git('checkout', '-q', '-b', 'fix', 'development'); // carries it over, rewrites migr.txt, adds gone.txt
    for (const f of ['mine.txt', 'migr.txt', 'gone.txt']) manager.notifyPathEvent(path.join(root, f));
    await manager.flush();
    expect(manager.getEntry('migr.txt')).toBeDefined(); // listed for now: the Bash call is open
    git('add', 'mine.txt');
    git('commit', '-q', '-m', 'agent commit'); // HEAD's newest reflog line is now a commit, not the checkout
    await manager.noteBranchSwitch();
    expect(manager.getEntry('migr.txt')).toBeUndefined();
    expect(manager.getEntry('gone.txt')).toBeUndefined();
    expect(manager.getEntry('mine.txt')?.status).toBe('modified');
  });
});

describe('git busy (index.lock) during a Bash call', () => {
  it('waits instead of blaming the Bash call; a file tool is not delayed', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-'));
    cleanup = () => fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(path.join(root, '.git'));
    const a = new AgentActivity(60);
    a.reset(root);
    const t = Date.now();
    a.ingest({ t, ev: 'pre', tool: 'Bash', id: 'b', cwd: root });
    a.ingest({ t, ev: 'pre', tool: 'Edit', id: 'e', cwd: root, file: path.join(root, 'x.ts') });
    expect(a.classify('y.ts', t)).toBe('claude');
    fs.writeFileSync(path.join(root, '.git', 'index.lock'), '');
    expect(a.classify('y.ts', t)).toBe('unknown');
    expect(a.classify('x.ts', t)).toBe('claude');
    fs.rmSync(path.join(root, '.git', 'index.lock'));
    expect(a.classify('y.ts', t)).toBe('claude');
  });
});
