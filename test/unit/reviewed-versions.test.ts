import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_VERSIONS } from '../../src/core/review-actions';
import { Fixture, makeFixture } from './helpers';

let fx: Fixture;
afterEach(async () => {
  await fx?.cleanup();
});

const start = async (files: Record<string, string>, over = {}) => {
  fx = await makeFixture(files, over);
  await fx.manager.startSession(fx.root);
};

const edit = async (rel: string, text: string) => {
  fx.write(rel, text);
  await fx.sync(rel);
};

const versionsOf = (rel: string) => fx.manager.getResolved().find((f) => f.path === rel)!.versions;
const textOf = async (key: string | undefined) => (key ? fx.manager.getVersionText(key) : undefined);

describe('reviewed versions', () => {
  it('keeps the file as it was left when its changes are kept', async () => {
    await start({ 'a.ts': 'one\n' });
    await edit('a.ts', 'two\n');
    await fx.manager.acceptFile('a.ts');
    const [v] = versionsOf('a.ts');
    expect(v.decision).toBe('accepted');
    expect(await textOf(v.key)).toBe('two\n');
  });

  it('keeps the file as it was left when its changes are undone', async () => {
    await start({ 'a.ts': 'one\n' });
    await edit('a.ts', 'two\n');
    await fx.manager.rejectFile('a.ts');
    const [v] = versionsOf('a.ts');
    expect(v.decision).toBe('rejected');
    expect(await textOf(v.key)).toBe('one\n');
  });

  it('keeps a version only once the last change of the file is resolved', async () => {
    await start({ 'a.ts': 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\n' });
    await edit('a.ts', 'A\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nL\n');
    const hunks = fx.manager.getEntry('a.ts')!.diff.hunks;
    expect(hunks).toHaveLength(2);
    await fx.manager.acceptHunk('a.ts', hunks[0].id);
    expect(fx.manager.getResolved()).toHaveLength(0);
    await fx.manager.rejectHunk('a.ts', fx.manager.getEntry('a.ts')!.diff.hunks[0].id);
    const versions = versionsOf('a.ts');
    expect(versions).toHaveLength(1);
    expect(await textOf(versions[0].key)).toBe('A\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\n');
  });

  it('keeps the newest versions first, and no more than the limit', async () => {
    await start({ 'a.ts': 'v0\n' });
    for (let i = 1; i <= MAX_VERSIONS + 2; i++) {
      await edit('a.ts', `v${i}\n`);
      await fx.manager.acceptFile('a.ts');
    }
    const versions = versionsOf('a.ts');
    expect(versions).toHaveLength(MAX_VERSIONS);
    expect(await Promise.all(versions.map((v) => textOf(v.key)))).toEqual(
      [7, 6, 5, 4, 3].map((i) => `v${i}\n`),
    );
    // the dropped ones are gone from the storage, not only from the list
    expect(fx.manager.snapshotStats()!.entries).toBe(1 + MAX_VERSIONS);
  });

  it('keeps what a deleted file was when the deletion is kept', async () => {
    await start({ 'a.ts': 'one\n' });
    fx.remove('a.ts');
    await fx.sync('a.ts');
    await fx.manager.acceptFile('a.ts');
    const [v] = versionsOf('a.ts');
    expect(v).toMatchObject({ decision: 'accepted', gone: true });
    expect(await textOf(v.key)).toBe('one\n');
  });

  it('keeps what a new file was when it is undone', async () => {
    await start({ 'a.ts': 'one\n' });
    await edit('new.ts', 'fresh\n');
    await fx.manager.rejectFile('new.ts');
    expect(fx.exists('new.ts')).toBe(false);
    const [v] = versionsOf('new.ts');
    expect(v).toMatchObject({ decision: 'rejected', gone: true });
    expect(await textOf(v.key)).toBe('fresh\n');
  });

  it('forgets every version on reset', async () => {
    await start({ 'a.ts': 'one\n', 'b.ts': 'b\n' });
    await edit('a.ts', 'two\n');
    await fx.manager.acceptFile('a.ts');
    const key = versionsOf('a.ts')[0].key!;
    await edit('b.ts', 'pending\n'); // accepted by the reset itself, which keeps no version of it
    await fx.manager.resetSession();
    expect(fx.manager.getResolved()).toEqual([]);
    expect(fx.manager.getPending()).toEqual([]);
    expect(fx.manager.hasVersion(key)).toBe(false);
    expect(fx.manager.snapshotStats()!.entries).toBe(2); // only the two baselines
  });

  it('forgets every version when the session ends, spilled ones included', async () => {
    await start({ 'a.ts': 'one\n' }, { snapshotMemoryBudget: 0 });
    await edit('a.ts', 'two\n');
    await fx.manager.acceptFile('a.ts');
    const key = versionsOf('a.ts')[0].key!;
    await fx.manager.finishSession();
    expect(fx.manager.hasVersion(key)).toBe(false);
    expect(fs.readdirSync(fx.spill).every((d) => fs.readdirSync(path.join(fx.spill, d)).length === 0)).toBe(true);
  });
});

describe('restoring a version', () => {
  /** a.ts reviewed twice: "one" (the start), then "two" kept, then "three" kept. */
  const twoRounds = async () => {
    await start({ 'a.ts': 'one\n' });
    await edit('a.ts', 'two\n');
    await fx.manager.acceptFile('a.ts');
    await edit('a.ts', 'three\n');
    await fx.manager.acceptFile('a.ts');
    return versionsOf('a.ts')[1].key!; // "two"
  };

  it('writes the version back and leaves nothing to review, and the list of versions as it was', async () => {
    const key = await twoRounds();
    const before = versionsOf('a.ts');
    expect(await fx.manager.restoreVersion('a.ts', key)).toEqual({ ok: true });
    expect(fx.read('a.ts')).toBe('two\n');
    expect(fx.manager.getPending()).toEqual([]);
    expect(await fx.manager.getBaselineText('a.ts')).toBe('two\n');
    expect(versionsOf('a.ts')).toEqual(before);
  });

  it('does not see its own write as a new change', async () => {
    const key = await twoRounds();
    await fx.manager.restoreVersion('a.ts', key);
    await fx.sync('a.ts');
    expect(fx.manager.getPending()).toEqual([]);
  });

  it('replaces whatever the file holds now, changes waiting for review included', async () => {
    const key = await twoRounds();
    await edit('a.ts', 'four\n');
    expect(fx.manager.getPending()).toHaveLength(1);
    expect(await fx.manager.restoreVersion('a.ts', key)).toEqual({ ok: true });
    expect(fx.read('a.ts')).toBe('two\n');
    expect(fx.manager.getPending()).toEqual([]);
  });

  it('refuses a version that is gone', async () => {
    await twoRounds();
    expect(await fx.manager.restoreVersion('a.ts', 'reviewed#999')).toMatchObject({ ok: false, kind: 'not-found' });
  });

  it('brings back a deleted file', async () => {
    await start({ 'a.ts': 'one\n' });
    fx.remove('a.ts');
    await fx.sync('a.ts');
    await fx.manager.acceptFile('a.ts');
    expect(await fx.manager.restoreVersion('a.ts', versionsOf('a.ts')[0].key!)).toEqual({ ok: true });
    expect(fx.read('a.ts')).toBe('one\n');
    expect(fx.manager.getPending()).toEqual([]);
    await fx.sync('a.ts');
    expect(fx.manager.getPending()).toEqual([]);
  });
});

