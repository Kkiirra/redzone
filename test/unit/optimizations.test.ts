import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { compareTreeOrder } from '../../src/core/review-state';
import { debounce } from '../../src/utils/debounce';
import { Fixture, makeFixture } from './helpers';

let fx: Fixture | undefined;
afterEach(async () => {
  await fx?.cleanup();
  fx = undefined;
});

const start = async (files: Record<string, string>, over = {}) => {
  fx = await makeFixture(files, over);
  await fx.manager.startSession(fx.root);
  return fx;
};

describe('.gitignore support', () => {
  it('does not snapshot or review git-ignored files', async () => {
    const f = await start({
      '.gitignore': 'target/\n*.log\n',
      'src/main.rs': 'fn main() {}\n',
      'target/debug/app.d': 'deps\n',
      'run.log': 'log\n',
    });
    expect(f.manager.info().filesSnapshotted).toBe(2); // .gitignore + main.rs
    expect(f.manager.explain('run.log')).toBe('ignored by .gitignore');
    f.write('target/debug/new.o', 'obj\n');
    f.write('build.log', 'x\n');
    f.write('src/lib.rs', 'pub fn x() {}\n');
    await f.sync('target/debug/new.o', 'build.log', 'src/lib.rs');
    expect(f.manager.getPending().map((p) => p.path)).toEqual(['src/lib.rs']);
  });

  it('honours nested .gitignore files created mid-session in the same burst', async () => {
    const f = await start({ 'README.md': 'r\n' });
    f.write('crate/.gitignore', 'target/\n');
    f.write('crate/target/x.o', 'o\n');
    f.write('crate/src/main.rs', 'm\n');
    // events in the "wrong" order: artifact first
    await f.sync('crate/target/x.o', 'crate/src/main.rs', 'crate/.gitignore');
    expect(f.manager.getPending().map((p) => p.path)).toEqual(['crate/src/main.rs', 'crate/.gitignore']);
  });

  it('drops already-listed new files once a .gitignore covers them', async () => {
    const f = await start({ 'a.ts': 'a\n' });
    f.write('cache/blob.txt', 'b\n');
    await f.sync('cache/blob.txt');
    expect(f.manager.getEntry('cache/blob.txt')).toBeDefined();
    f.write('.gitignore', 'cache/\n');
    await f.sync('.gitignore');
    expect(f.manager.getEntry('cache/blob.txt')).toBeUndefined();
  });

  it('keeps reviewing snapshotted files even if they become ignored', async () => {
    const f = await start({ 'config.json': '{}\n' });
    f.write('.gitignore', 'config.json\n');
    f.write('config.json', '{"a":1}\n');
    await f.sync('.gitignore', 'config.json');
    expect(f.manager.getEntry('config.json')?.status).toBe('modified');
  });

  it('removing an ignore rule never turns a pre-existing ignored file into a "new" file', async () => {
    const f = await start({ '.gitignore': 'secret.env\n', 'secret.env': 'KEY=1\n' });
    f.write('.gitignore', '# rule removed\n');
    f.write('secret.env', 'KEY=2\n');
    await f.sync('.gitignore', 'secret.env');
    // rejecting it as "added" would delete a file that existed before the session
    expect(f.manager.getEntry('secret.env')).toBeUndefined();
  });

  it('can be disabled', async () => {
    const f = await start({ '.gitignore': '*.log\n', 'a.log': 'x\n' }, { respectGitignore: false });
    expect(f.manager.info().filesSnapshotted).toBe(2);
  });
});

describe('efficient rescans', () => {
  it('refresh still detects a same-size edit made right after the last read (racy window)', async () => {
    const f = await start({ 'a.ts': 'aaaa\n' });
    f.write('a.ts', 'bbbb\n');
    await f.manager.refresh();
    expect(f.manager.getEntry('a.ts')).toBeDefined();
  });

  it('refresh detects edits to files with old mtimes', async () => {
    const f = await start({ 'old.ts': 'x\n' });
    const abs = path.join(f.root, 'old.ts');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(abs, past, past);
    await f.manager.refresh(); // re-read once with an old mtime -> stamp becomes trustworthy
    f.write('old.ts', 'changed\n');
    await f.manager.refresh();
    expect(f.manager.getEntry('old.ts')?.status).toBe('modified');
  });

  it('a deleted directory with many tracked files is detected from one event', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 200; i++) files[`gen/f${i}.ts`] = `${i}\n`;
    files['keep.ts'] = 'k\n';
    const f = await start(files);
    f.remove('gen');
    await f.sync('gen');
    expect(f.manager.info().pending).toBe(200);
  });
});

describe('review flow helpers', () => {
  it('orders files like the tree (folders first) and navigates with wrap-around', async () => {
    expect(['b.ts', 'a/z.ts', 'a/b/c.ts', 'a.ts'].sort(compareTreeOrder)).toEqual(['a/b/c.ts', 'a/z.ts', 'a.ts', 'b.ts']);
    const f = await start({ 'x.ts': '1\n', 'src/a.ts': '1\n', 'src/b.ts': '1\n' });
    for (const p of ['x.ts', 'src/a.ts', 'src/b.ts']) f.write(p, '2\n');
    await f.sync('x.ts', 'src/a.ts', 'src/b.ts');
    expect(f.manager.nextPending()).toBe('src/a.ts');
    expect(f.manager.nextPending('src/a.ts')).toBe('src/b.ts');
    expect(f.manager.nextPending('x.ts')).toBe('src/a.ts'); // wraps
    expect(f.manager.nextPending('src/a.ts', -1)).toBe('x.ts');
  });

  it('accepts only the given paths', async () => {
    const f = await start({ 'a.ts': '1\n', 'b.ts': '1\n', 'c.ts': '1\n' });
    for (const p of ['a.ts', 'b.ts', 'c.ts']) f.write(p, '2\n');
    await f.sync('a.ts', 'b.ts', 'c.ts');
    expect((await f.manager.acceptAll(['a.ts', 'c.ts'])).accepted).toBe(2);
    expect(f.manager.getPending().map((p) => p.path)).toEqual(['b.ts']);
  });
});

describe('debounce maxWait', () => {
  it('flushes during a continuous burst instead of waiting for silence', async () => {
    let calls = 0;
    const d = debounce(() => calls++, () => 50, () => 120);
    const t0 = Date.now();
    while (Date.now() - t0 < 300) {
      d();
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(calls).toBeGreaterThanOrEqual(2);
    d.cancel();
  });
});
