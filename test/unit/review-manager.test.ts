import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { Fixture, makeFixture } from './helpers';

let fx: Fixture;
afterEach(async () => {
  await fx?.cleanup();
});

const start = async (files: Record<string, string | Buffer>, over = {}, hooks?: { isDirty?(p: string): boolean }) => {
  fx = await makeFixture(files, over, hooks);
  await fx.manager.startSession(fx.root);
  return fx;
};

describe('session & snapshots', () => {
  it('captures the initial snapshot and starts with nothing pending', async () => {
    await start({ 'a.ts': 'a\n', 'src/b.ts': 'b\n' });
    expect(fx.manager.active).toBe(true);
    expect(fx.manager.info()).toMatchObject({ status: 'active', filesSnapshotted: 2, pending: 0 });
    expect(await fx.manager.getBaselineText('src/b.ts')).toBe('b\n');
  });

  it('does not snapshot excluded directories, binaries or large files, and can explain why', async () => {
    await start(
      {
        'keep.ts': 'k\n',
        'node_modules/pkg/index.js': 'x',
        '.git/HEAD': 'ref',
        'dist/out.js': 'x',
        'img.png': Buffer.from([1, 2, 0, 3, 4]),
        'big.txt': 'x'.repeat(2000),
        'latin1.txt': Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]),
      },
      { maxFileSize: 1024 },
    );
    expect(fx.manager.info().filesSnapshotted).toBe(1);
    expect(fx.manager.explain('node_modules/pkg/index.js')).toMatch(/excluded by pattern/);
    expect(fx.manager.explain('img.png')).toMatch(/binary/);
    expect(fx.manager.explain('big.txt')).toMatch(/too-large/);
    expect(fx.manager.explain('latin1.txt')).toMatch(/encoding/);
    expect(fx.manager.explain('keep.ts')).toBe('reviewed');
    // changes inside excluded dirs are ignored
    fx.write('node_modules/pkg/index.js', 'changed');
    await fx.sync('node_modules/pkg/index.js');
    expect(fx.manager.info().pending).toBe(0);
  });

  it('spills baselines to disk when over the memory budget and still diffs correctly', async () => {
    await start({ 'a.ts': 'aaaa\n', 'b.ts': 'bbbb\n' }, { snapshotMemoryBudget: 5 });
    expect(fx.manager.snapshotStats()!.spilledBytes).toBeGreaterThan(0);
    fx.write('b.ts', 'BBBB\n');
    fx.write('a.ts', 'AAAA\n');
    await fx.sync('a.ts', 'b.ts');
    expect(fx.manager.getPending().map((f) => f.path)).toEqual(['a.ts', 'b.ts']);
    expect(await fx.manager.getBaselineText('a.ts')).toBe('aaaa\n');
  });

  it('finish clears everything including spilled files', async () => {
    await start({ 'a.ts': 'aaaa\n' }, { snapshotMemoryBudget: 0 });
    fx.write('a.ts', 'x\n');
    await fx.sync('a.ts');
    await fx.manager.finishSession();
    expect(fx.manager.active).toBe(false);
    expect(fx.manager.getPending()).toHaveLength(0);
    expect(fs.readdirSync(fx.spill).every((d) => fs.readdirSync(path.join(fx.spill, d)).length === 0)).toBe(true);
    expect(fx.read('a.ts')).toBe('x\n'); // finishing never touches files
  });
});

describe('detecting changes', () => {
  it('detects a modified file with stats', async () => {
    await start({ 'a.ts': 'one\ntwo\n' });
    fx.write('a.ts', 'one\nTWO\nthree\n');
    await fx.sync('a.ts');
    const e = fx.manager.getEntry('a.ts')!;
    expect(e).toMatchObject({ status: 'modified', additions: 2, deletions: 1 });
  });

  it('detects a new file (baseline = non-existent)', async () => {
    await start({ 'a.ts': 'a\n' });
    fx.write('src/new.ts', 'n\n');
    await fx.sync('src/new.ts');
    expect(fx.manager.getEntry('src/new.ts')).toMatchObject({ status: 'added', additions: 1 });
  });

  it('detects a deleted file and keeps its snapshot', async () => {
    await start({ 'a.ts': 'a\nb\n' });
    fx.remove('a.ts');
    await fx.sync('a.ts');
    expect(fx.manager.getEntry('a.ts')).toMatchObject({ status: 'deleted', deletions: 2 });
    expect(await fx.manager.getBaselineText('a.ts')).toBe('a\nb\n');
  });

  it('detects deletion of a whole directory from a single directory event', async () => {
    await start({ 'd/a.ts': 'a\n', 'd/sub/b.ts': 'b\n', 'keep.ts': 'k\n' });
    fx.remove('d');
    await fx.sync('d');
    expect(fx.manager.getPending().map((f) => `${f.path}:${f.status}`)).toEqual(['d/sub/b.ts:deleted', 'd/a.ts:deleted']);
  });

  it('discovers files in a directory created in one event', async () => {
    await start({ 'keep.ts': 'k\n' });
    fx.write('newdir/x.ts', 'x\n');
    fx.write('newdir/deep/y.ts', 'y\n');
    await fx.sync('newdir');
    expect(fx.manager.getPending().map((f) => f.path)).toEqual(['newdir/deep/y.ts', 'newdir/x.ts']);
  });

  it('removes a file from pending when it returns to its baseline', async () => {
    await start({ 'a.ts': 'orig\n' });
    fx.write('a.ts', 'changed\n');
    await fx.sync('a.ts');
    expect(fx.manager.info().pending).toBe(1);
    fx.write('a.ts', 'orig\n');
    await fx.sync('a.ts');
    expect(fx.manager.info().pending).toBe(0);
  });

  it('a file created and deleted again leaves nothing behind', async () => {
    await start({});
    fx.write('tmp.ts', 't\n');
    await fx.sync('tmp.ts');
    expect(fx.manager.info().pending).toBe(1);
    fx.remove('tmp.ts');
    await fx.sync('tmp.ts');
    expect(fx.manager.info().pending).toBe(0);
  });

  it('keeps the ORIGINAL baseline across multiple changes to the same file', async () => {
    await start({ 'a.ts': 'v0\n' });
    for (const v of ['v1\n', 'v2\n', 'v3\n']) {
      fx.write('a.ts', v);
      await fx.sync('a.ts');
    }
    expect(await fx.manager.getBaselineText('a.ts')).toBe('v0\n');
    expect(fx.manager.getEntry('a.ts')!.diff.currentContent).toBe('v3\n');
  });

  it('is robust to duplicate and out-of-order events (disk is the source of truth)', async () => {
    await start({ 'a.ts': 'a\n' });
    fx.write('a.ts', 'b\n');
    for (let i = 0; i < 20; i++) fx.manager.notifyPathEvent(path.join(fx.root, 'a.ts'));
    fx.remove('a.ts'); // event order: change..., then file vanished before we looked
    await fx.manager.flush();
    expect(fx.manager.getEntry('a.ts')!.status).toBe('deleted');
    fx.write('a.ts', 'a\n');
    await fx.sync('a.ts', 'a.ts');
    expect(fx.manager.info().pending).toBe(0);
  });

  it('ignores events outside the workspace', async () => {
    await start({ 'a.ts': 'a\n' });
    fx.manager.notifyPathEvent(path.join(fx.root, '..', 'elsewhere.ts'));
    await fx.manager.flush();
    expect(fx.manager.info().pending).toBe(0);
  });

  it('marks a delete + identical add as a rename', async () => {
    await start({ 'old.ts': 'same content\n' });
    fx.remove('old.ts');
    fx.write('moved/new.ts', 'same content\n');
    await fx.sync('old.ts', 'moved/new.ts');
    expect(fx.manager.getEntry('moved/new.ts')!.renamedFrom).toBe('old.ts');
    expect(fx.manager.getEntry('old.ts')!.renamedTo).toBe('moved/new.ts');
  });

  it('refresh() finds changes whose events were missed', async () => {
    await start({ 'a.ts': 'a\n', 'b.ts': 'b\n' });
    fx.write('a.ts', 'A\n');
    fx.remove('b.ts');
    fx.write('c.ts', 'c\n');
    await fx.manager.refresh();
    expect(fx.manager.getPending().map((f) => `${f.path}:${f.status}`)).toEqual(['a.ts:modified', 'b.ts:deleted', 'c.ts:added']);
  });

  it('does not treat a pre-existing but unreviewable file as new when it becomes reviewable', async () => {
    await start({ 'big.txt': 'x'.repeat(5000) }, { maxFileSize: 1024 });
    fx.write('big.txt', 'now small\n');
    await fx.sync('big.txt');
    expect(fx.manager.info().pending).toBe(0); // adopted as baseline, never "added" (reject would delete it!)
    fx.write('big.txt', 'edited\n');
    await fx.sync('big.txt');
    expect(fx.manager.getEntry('big.txt')!.status).toBe('modified');
  });

  it('ignores binary / oversized files that appear later, and records why', async () => {
    await start({}, { maxFileSize: 100 });
    fx.write('b.bin', Buffer.from([0, 1, 2]));
    fx.write('huge.txt', 'x'.repeat(500));
    await fx.sync('b.bin', 'huge.txt');
    expect(fx.manager.info().pending).toBe(0);
    expect(fx.manager.explain('huge.txt')).toMatch(/too-large/);
  });
});

describe('accept / reject files', () => {
  it('accept modified: current becomes baseline, moves to accepted', async () => {
    await start({ 'a.ts': 'a\n' });
    fx.write('a.ts', 'b\n');
    await fx.sync('a.ts');
    expect(await fx.manager.acceptFile('a.ts')).toEqual({ ok: true });
    expect(fx.manager.info().pending).toBe(0);
    expect(await fx.manager.getBaselineText('a.ts')).toBe('b\n');
    expect(fx.manager.getResolved()).toMatchObject([{ path: 'a.ts', decision: 'accepted' }]);
    expect(fx.read('a.ts')).toBe('b\n');
    // and a further edit diffs against the NEW baseline
    fx.write('a.ts', 'c\n');
    await fx.sync('a.ts');
    expect(fx.manager.getEntry('a.ts')!.diff.hunks[0]).toMatchObject({ originalText: 'b\n', proposedText: 'c\n' });
  });

  it('reject modified: restores the original', async () => {
    await start({ 'a.ts': 'a\n' });
    fx.write('a.ts', 'b\n');
    await fx.sync('a.ts');
    expect(await fx.manager.rejectFile('a.ts')).toEqual({ ok: true });
    expect(fx.read('a.ts')).toBe('a\n');
    expect(fx.manager.info().pending).toBe(0);
    expect(fx.manager.getResolved()[0].decision).toBe('rejected');
  });

  it('accept new file keeps it and makes it the baseline', async () => {
    await start({});
    fx.write('n.ts', 'n\n');
    await fx.sync('n.ts');
    await fx.manager.acceptFile('n.ts');
    expect(fx.exists('n.ts')).toBe(true);
    expect(fx.manager.info().pending).toBe(0);
    fx.write('n.ts', 'n2\n');
    await fx.sync('n.ts');
    expect(fx.manager.getEntry('n.ts')!.status).toBe('modified');
  });

  it('reject new file deletes it', async () => {
    await start({ 'keep.ts': 'k\n' });
    fx.write('n.ts', 'n\n');
    await fx.sync('n.ts');
    expect(await fx.manager.rejectFile('n.ts')).toEqual({ ok: true });
    expect(fx.exists('n.ts')).toBe(false);
    expect(fx.manager.info().pending).toBe(0);
  });

  it('reject deleted file restores it (including nested directories)', async () => {
    await start({ 'd/sub/a.ts': 'orig\n' });
    fx.remove('d');
    await fx.sync('d');
    expect(await fx.manager.rejectFile('d/sub/a.ts')).toEqual({ ok: true });
    expect(fx.read('d/sub/a.ts')).toBe('orig\n');
    expect(fx.manager.info().pending).toBe(0);
  });

  it('accept deleted file: deletion becomes the baseline', async () => {
    await start({ 'a.ts': 'a\n' });
    fx.remove('a.ts');
    await fx.sync('a.ts');
    await fx.manager.acceptFile('a.ts');
    expect(fx.manager.info().pending).toBe(0);
    fx.write('a.ts', 'back\n');
    await fx.sync('a.ts');
    expect(fx.manager.getEntry('a.ts')!.status).toBe('added');
  });

  it('preserves CRLF and BOM through reject', async () => {
    const orig = '﻿line1\r\nline2\r\n';
    await start({ 'w.txt': orig });
    fx.write('w.txt', 'changed\r\n');
    await fx.sync('w.txt');
    await fx.manager.rejectFile('w.txt');
    expect(fs.readFileSync(path.join(fx.root, 'w.txt'))).toEqual(Buffer.from(orig, 'utf8'));
  });

  it('accept all / reject all', async () => {
    await start({ 'a.ts': 'a\n', 'b.ts': 'b\n', 'c.ts': 'c\n' });
    fx.write('a.ts', 'A\n');
    fx.remove('b.ts');
    fx.write('new.ts', 'n\n');
    await fx.sync('a.ts', 'b.ts', 'new.ts');
    expect((await fx.manager.acceptAll()).accepted).toBe(3);
    expect(fx.manager.info().pending).toBe(0);
    expect(fx.exists('b.ts')).toBe(false);

    fx.write('a.ts', 'AA\n');
    fx.write('c.ts', 'C\n');
    fx.write('z.ts', 'z\n');
    await fx.sync('a.ts', 'c.ts', 'z.ts');
    const r = await fx.manager.rejectAll();
    expect(r.rejected).toBe(3);
    expect(fx.read('a.ts')).toBe('A\n');
    expect(fx.read('c.ts')).toBe('c\n');
    expect(fx.exists('z.ts')).toBe(false);
    expect(fx.manager.info().pending).toBe(0);
  });

  it('reset makes the current state the new baseline', async () => {
    await start({ 'a.ts': 'a\n' });
    fx.write('a.ts', 'b\n');
    await fx.sync('a.ts');
    await fx.manager.resetSession();
    expect(fx.manager.info()).toMatchObject({ pending: 0, resolved: 0 });
    expect(await fx.manager.getBaselineText('a.ts')).toBe('b\n');
  });
});

describe('conflict detection', () => {
  it('refuses to overwrite a file that changed since it was inspected, then allows force', async () => {
    await start({ 'a.ts': 'orig\n' });
    fx.write('a.ts', 'ai edit\n');
    await fx.sync('a.ts');
    // the user (or another process) edits the file; the event has not been processed yet
    fx.write('a.ts', 'ai edit\nuser typed this\n');
    const r = await fx.manager.rejectFile('a.ts');
    expect(r).toMatchObject({ ok: false, kind: 'conflict', reason: 'changed-since-inspected' });
    expect(fx.read('a.ts')).toBe('ai edit\nuser typed this\n'); // preserved
    // the model has been refreshed so the user can see the new content
    expect(fx.manager.getEntry('a.ts')!.diff.currentContent).toBe('ai edit\nuser typed this\n');
    // explicit force overwrites
    expect(await fx.manager.rejectFile('a.ts', true)).toEqual({ ok: true });
    expect(fx.read('a.ts')).toBe('orig\n');
  });

  it('refuses to reject a new file that was edited since inspected', async () => {
    await start({});
    fx.write('n.ts', 'v1\n');
    await fx.sync('n.ts');
    fx.write('n.ts', 'v2 by user\n');
    expect(await fx.manager.rejectFile('n.ts')).toMatchObject({ ok: false, kind: 'conflict' });
    expect(fx.exists('n.ts')).toBe(true);
  });

  it('refuses to restore a deleted file that was recreated meanwhile', async () => {
    await start({ 'a.ts': 'orig\n' });
    fx.remove('a.ts');
    await fx.sync('a.ts');
    fx.write('a.ts', 'recreated by user\n');
    expect(await fx.manager.rejectFile('a.ts')).toMatchObject({ ok: false, kind: 'conflict' });
    expect(fx.read('a.ts')).toBe('recreated by user\n');
  });

  it('reports unsaved editor changes as a conflict', async () => {
    let dirty = true;
    await start({ 'a.ts': 'a\n' }, {}, { isDirty: () => dirty });
    fx.write('a.ts', 'b\n');
    await fx.sync('a.ts');
    expect(await fx.manager.rejectFile('a.ts')).toMatchObject({ ok: false, kind: 'conflict', reason: 'unsaved-editor' });
    expect(fx.read('a.ts')).toBe('b\n');
    dirty = false;
    expect(await fx.manager.rejectFile('a.ts')).toEqual({ ok: true });
  });

  it('reject all skips conflicting files and reports them', async () => {
    await start({ 'a.ts': 'a\n', 'b.ts': 'b\n' });
    fx.write('a.ts', 'A\n');
    fx.write('b.ts', 'B\n');
    await fx.sync('a.ts', 'b.ts');
    fx.write('b.ts', 'B plus user edit\n');
    const r = await fx.manager.rejectAll();
    expect(r.rejected).toBe(1);
    expect(r.conflicts.map((c) => c.path)).toEqual(['b.ts']);
    expect(fx.read('a.ts')).toBe('a\n');
    expect(fx.read('b.ts')).toBe('B plus user edit\n');
    const forced = await fx.manager.rejectAll(true, ['b.ts']);
    expect(forced.rejected).toBe(1);
    expect(fx.read('b.ts')).toBe('b\n');
  });

  it('accept never touches the disk', async () => {
    await start({ 'a.ts': 'a\n' });
    fx.write('a.ts', 'b\n');
    await fx.sync('a.ts');
    fx.write('a.ts', 'b\nc\n'); // newer content unseen
    await fx.manager.acceptFile('a.ts');
    expect(fx.read('a.ts')).toBe('b\nc\n');
    // accepted what was seen; the newer edit is reported as a fresh pending change
    expect(await fx.manager.getBaselineText('a.ts')).toBe('b\n');
    expect(fx.manager.getEntry('a.ts')!.diff.hunks[0].proposedText).toBe('c\n');
  });
});

describe('hunk-level review', () => {
  const original = 'function calculate() {\n  return 10;\n}\n';
  const proposed = 'function calculate() {\n  const value = 20;\n  console.log(value);\n  return value;\n}\n';
  const multi = (v: string[]) => v.join('\n') + '\n';
  const base = multi(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']);
  const changed = multi(['a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'I', 'j', 'k']);

  it('accepts one hunk and rejects another, updating baseline/disk consistently', async () => {
    await start({ 'a.ts': base });
    fx.write('a.ts', changed);
    await fx.sync('a.ts');
    let hunks = fx.manager.getEntry('a.ts')!.diff.hunks;
    expect(hunks).toHaveLength(3);

    // accept hunk 1 (b -> B): baseline updated, disk untouched
    expect(await fx.manager.acceptHunk('a.ts', hunks[0].id)).toEqual({ ok: true });
    expect(await fx.manager.getBaselineText('a.ts')).toBe(multi(['a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']));
    expect(fx.read('a.ts')).toBe(changed);
    hunks = fx.manager.getEntry('a.ts')!.diff.hunks;
    expect(hunks).toHaveLength(2);

    // reject hunk (i -> I): disk updated, baseline untouched
    const second = hunks.find((h) => h.proposedText === 'I\n')!;
    expect(await fx.manager.rejectHunk('a.ts', second.id)).toEqual({ ok: true });
    expect(fx.read('a.ts')).toBe(multi(['a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k']));
    hunks = fx.manager.getEntry('a.ts')!.diff.hunks;
    expect(hunks).toHaveLength(1);
    expect(hunks[0].proposedText).toBe('k\n');

    // reject the last: file now equals the baseline, so it is resolved
    expect(await fx.manager.rejectHunk('a.ts', hunks[0].id)).toEqual({ ok: true });
    expect(fx.read('a.ts')).toBe(multi(['a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']));
    expect(fx.manager.info().pending).toBe(0);
    // the whole file's size, not just the hunk that was resolved last
    expect(fx.manager.getResolved()[0]).toMatchObject({ path: 'a.ts', decision: 'accepted', additions: 3, deletions: 2 });
  });

  it('the calculate() example: keep the variable, drop the logging', async () => {
    await start({ 'c.ts': original });
    fx.write('c.ts', proposed);
    await fx.sync('c.ts');
    const hunks = fx.manager.getEntry('c.ts')!.diff.hunks;
    // one contiguous hunk in line-diff terms; accept it, then edit to introduce a separate hunk
    expect(await fx.manager.acceptHunk('c.ts', hunks[0].id)).toEqual({ ok: true });
    expect(fx.manager.info().pending).toBe(0);
    fx.write('c.ts', proposed.replace('  console.log(value);\n', ''));
    await fx.sync('c.ts');
    expect(fx.manager.getEntry('c.ts')!.diff.hunks[0]).toMatchObject({ originalText: '  console.log(value);\n', proposedText: '' });
    // rejecting the deletion hunk re-inserts the line at the right place
    const h = fx.manager.getEntry('c.ts')!.diff.hunks[0];
    expect(await fx.manager.rejectHunk('c.ts', h.id)).toEqual({ ok: true });
    expect(fx.read('c.ts')).toBe(proposed);
  });

  it('rejecting a pure-deletion hunk re-inserts the lines', async () => {
    await start({ 'a.ts': base });
    fx.write('a.ts', multi(['a', 'b', 'c', 'e', 'f', 'g', 'h', 'i', 'j']));
    await fx.sync('a.ts');
    const h = fx.manager.getEntry('a.ts')!.diff.hunks[0];
    expect(h).toMatchObject({ originalText: 'd\n', proposedText: '' });
    await fx.manager.rejectHunk('a.ts', h.id);
    expect(fx.read('a.ts')).toBe(base);
  });

  it('hunk conflict: file edited since inspection -> refuses, then force re-locates the hunk contextually', async () => {
    await start({ 'a.ts': base });
    fx.write('a.ts', changed);
    await fx.sync('a.ts');
    const hunk = fx.manager.getEntry('a.ts')!.diff.hunks.find((h) => h.proposedText === 'I\n')!;
    // someone prepends lines, shifting everything
    fx.write('a.ts', 'header1\nheader2\n' + changed);
    const r = await fx.manager.rejectHunk('a.ts', hunk.id);
    expect(r).toMatchObject({ ok: false, kind: 'conflict', reason: 'changed-since-inspected' });
    expect(fx.read('a.ts')).toBe('header1\nheader2\n' + changed);
    // the model was refreshed; the hunk (same content) still has the same id? positions moved so look it up again
    const refreshed = fx.manager.getEntry('a.ts')!.diff.hunks.find((h) => h.proposedText === 'I\n')!;
    expect(await fx.manager.rejectHunk('a.ts', refreshed.id, true)).toEqual({ ok: true });
    expect(fx.read('a.ts')).toBe('header1\nheader2\n' + changed.replace('I\n', 'i\n'));
  });

  it('reports an ambiguous patch as a conflict instead of guessing', async () => {
    await start({ 'a.ts': 'x\nfoo\ny\n' });
    fx.write('a.ts', 'x\nbar\ny\n');
    await fx.sync('a.ts');
    const hunk = fx.manager.getEntry('a.ts')!.diff.hunks[0];
    // after inspection the file becomes something where the proposed line occurs twice without the old context
    fx.write('a.ts', 'q\nbar\nbar\nz\n');
    const r = await fx.manager.rejectHunk('a.ts', hunk.id, true);
    expect(r).toMatchObject({ ok: false, kind: 'conflict' });
    expect(['patch-ambiguous', 'hunk-not-found']).toContain((r as { reason: string }).reason);
    expect(fx.read('a.ts')).toBe('q\nbar\nbar\nz\n');
  });

  it('unknown hunk id is a conflict, not a crash', async () => {
    await start({ 'a.ts': 'a\n' });
    fx.write('a.ts', 'b\n');
    await fx.sync('a.ts');
    expect(await fx.manager.acceptHunk('a.ts', 'nope')).toMatchObject({ ok: false, kind: 'conflict', reason: 'hunk-not-found' });
    expect(await fx.manager.rejectHunk('a.ts', 'nope')).toMatchObject({ ok: false, kind: 'conflict', reason: 'hunk-not-found' });
  });

  it('hunk actions on added / deleted files act on the whole file', async () => {
    await start({ 'd.ts': 'd\n' });
    fx.write('n.ts', 'n\n');
    fx.remove('d.ts');
    await fx.sync('n.ts', 'd.ts');
    await fx.manager.rejectHunk('n.ts', fx.manager.getEntry('n.ts')!.diff.hunks[0].id);
    await fx.manager.rejectHunk('d.ts', fx.manager.getEntry('d.ts')!.diff.hunks[0].id);
    expect(fx.exists('n.ts')).toBe(false);
    expect(fx.read('d.ts')).toBe('d\n');
  });
});

describe('git / unrelated state', () => {
  it('never touches files other than the reviewed ones, nor .git', async () => {
    await start({ 'a.ts': 'a\n', 'other.ts': 'o\n', '.git/HEAD': 'ref: refs/heads/main\n', '.git/index': 'idx' });
    const before = fs.statSync(path.join(fx.root, 'other.ts')).mtimeMs;
    fx.write('a.ts', 'b\n');
    await fx.sync('a.ts');
    await fx.manager.rejectFile('a.ts');
    await fx.manager.finishSession();
    expect(fs.statSync(path.join(fx.root, 'other.ts')).mtimeMs).toBe(before);
    expect(fx.read('.git/HEAD')).toBe('ref: refs/heads/main\n');
    expect(fx.read('.git/index')).toBe('idx');
  });
});
