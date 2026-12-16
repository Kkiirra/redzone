import { describe, expect, it } from 'vitest';
import { judgeChange } from '../../src/core/attribution-gate';
import { AttributionPolicy, Verdict } from '../../src/core/attribution';
import { OwnWrites } from '../../src/core/own-writes';
import { PathLock } from '../../src/core/path-lock';
import { DiffEngine } from '../../src/diff/diff-engine';
import { ChangedFile } from '../../src/types/changed-file';

const policy = (verdict: Verdict): AttributionPolicy => ({
  eventsSeen: 0,
  reset() {},
  ingest() {},
  noteUserSave() {},
  classify: () => verdict,
});

const base = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].join('\n') + '\n';
const withAgentEdit = base.replace('b\n', 'B\n');

function pendingEntry(): ChangedFile {
  const diff = new DiffEngine().compute('f.ts', base, withAgentEdit);
  return { path: 'f.ts', status: 'modified', additions: 1, deletions: 1, diff, currentHash: 'h', baselineVersion: 1, updatedAt: 0 };
}

const input = (over: Partial<Parameters<typeof judgeChange>[0]> = {}) => ({
  policy: policy('other'),
  isOwnWrite: false,
  rel: 'f.ts',
  mtimeMs: 1,
  nextContent: withAgentEdit,
  baseline: base,
  ...over,
});

describe('judgeChange', () => {
  it('lists agent changes and our own writes, waits when the author is unknown', () => {
    expect(judgeChange(input({ policy: policy('claude') }))).toEqual({ action: 'list' });
    expect(judgeChange(input({ isOwnWrite: true }))).toEqual({ action: 'list' });
    expect(judgeChange(input({ policy: policy('unknown') }))).toEqual({ action: 'wait' });
  });

  it("adopts someone else's change when nothing of the agent is pending", () => {
    expect(judgeChange(input())).toEqual({ action: 'adopt' });
  });

  it("folds someone else's edit into the baseline when agent changes are pending", () => {
    const edited = withAgentEdit.replace('g\n', 'g;\n');
    const decision = judgeChange(input({ existing: pendingEntry(), nextContent: edited }));
    expect(decision).toEqual({ action: 'fold', baseline: base.replace('g\n', 'g;\n') });
  });

  it('lists when there is nothing to fold (the file was deleted)', () => {
    expect(judgeChange(input({ existing: pendingEntry(), nextContent: undefined }))).toEqual({ action: 'list' });
  });
});

describe('OwnWrites', () => {
  it('recognizes what we wrote until the file has other content', () => {
    const own = new OwnWrites();
    own.remember('a.ts', 'text\n');
    const hash = (own as unknown as { hashes: Map<string, string> }).hashes.get('a.ts');
    expect(own.isOwn('a.ts', hash)).toBe(true);
    expect(own.isOwn('a.ts', 'something else')).toBe(false);
    expect(own.isOwn('a.ts', undefined)).toBe(false);
    own.settle('a.ts', hash); // same content: still ours
    expect(own.isOwn('a.ts', hash)).toBe(true);
    own.settle('a.ts', 'other'); // changed meanwhile: forgotten
    expect(own.isOwn('a.ts', hash)).toBe(false);
  });
});

describe('PathLock', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('runs jobs for one key strictly in order, even when an earlier one fails', async () => {
    const lock = new PathLock();
    const order: string[] = [];
    const first = lock.run('a', async () => {
      await sleep(30);
      order.push('first');
      throw new Error('boom');
    });
    const second = lock.run('a', async () => {
      order.push('second');
      return 2;
    });
    await expect(first).rejects.toThrow('boom');
    expect(await second).toBe(2);
    expect(order).toEqual(['first', 'second']);
  });

  it('lets different keys run in parallel', async () => {
    const lock = new PathLock();
    const started: string[] = [];
    await Promise.all([
      lock.run('a', async () => { started.push('a'); await sleep(40); }),
      lock.run('b', async () => { started.push('b'); }),
    ]);
    expect(started).toEqual(['a', 'b']);
  });

  it('reports slow jobs', async () => {
    const slow: string[] = [];
    const lock = new PathLock((key) => slow.push(key));
    await lock.run('slowfile', () => sleep(130));
    expect(slow).toEqual(['slowfile']);
  });
});
