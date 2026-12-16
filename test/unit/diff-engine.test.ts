import { describe, expect, it } from 'vitest';
import { DiffEngine } from '../../src/diff/diff-engine';
import { applyHunkToBaseline, PatchConflictError, revertHunkInCurrent } from '../../src/diff/diff-hunk';

const engine = new DiffEngine();

describe('DiffEngine', () => {
  it('reports no changes for identical content', () => {
    const d = engine.compute('a.ts', 'x\n', 'x\n');
    expect(d.hasChanges).toBe(false);
    expect(d.hunks).toHaveLength(0);
  });

  it('detects added, deleted and modified lines with counts', () => {
    const d = engine.compute('a.ts', 'a\nb\nc\n', 'a\nB\nc\nd\n');
    expect(d.status).toBe('modified');
    expect(d.additions).toBe(2);
    expect(d.deletions).toBe(1);
    expect(d.hunks).toHaveLength(2);
    expect(d.hunks[0]).toMatchObject({ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, originalText: 'b\n', proposedText: 'B\n' });
    expect(d.hunks[1]).toMatchObject({ oldStart: 4, oldLines: 0, newStart: 4, newLines: 1, proposedText: 'd\n' });
  });

  it('handles added, deleted and empty files', () => {
    const added = engine.compute('n.ts', undefined, 'one\ntwo\n');
    expect(added).toMatchObject({ status: 'added', additions: 2, deletions: 0, hasChanges: true });
    const deleted = engine.compute('n.ts', 'one\n', undefined);
    expect(deleted).toMatchObject({ status: 'deleted', additions: 0, deletions: 1, hasChanges: true });
    const emptyAdded = engine.compute('e.ts', undefined, '');
    expect(emptyAdded).toMatchObject({ status: 'added', hasChanges: true, additions: 0 });
    expect(engine.compute('e.ts', '', 'x\n').hasChanges).toBe(true);
  });

  it('produces stable hunk ids for identical input and distinct ids otherwise', () => {
    const a = engine.compute('a.ts', '1\n2\n3\n4\n5\n6\n7\n8\n', '1\nX\n3\n4\n5\n6\nY\n8\n');
    const b = engine.compute('a.ts', '1\n2\n3\n4\n5\n6\n7\n8\n', '1\nX\n3\n4\n5\n6\nY\n8\n');
    expect(a.hunks.map((h) => h.id)).toEqual(b.hunks.map((h) => h.id));
    expect(new Set(a.hunks.map((h) => h.id)).size).toBe(2);
  });

  it('preserves CRLF line endings', () => {
    const d = engine.compute('a.ts', 'a\r\nb\r\n', 'a\r\nc\r\n');
    expect(d.hunks[0].originalText).toBe('b\r\n');
    expect(d.hunks[0].proposedText).toBe('c\r\n');
  });
});

describe('hunk patching', () => {
  const original = 'function calculate() {\n  return 10;\n}\n';
  const proposed = 'function calculate() {\n  const value = 20;\n  console.log(value);\n  return value;\n}\n';

  it('applies a hunk to the baseline', () => {
    const d = engine.compute('a.ts', 'a\nb\nc\n', 'a\nB\nc\nd\n');
    expect(applyHunkToBaseline('a\nb\nc\n', d.hunks[0])).toBe('a\nB\nc\n');
    expect(applyHunkToBaseline('a\nb\nc\n', d.hunks[1])).toBe('a\nb\nc\nd\n');
  });

  it('refuses to apply a hunk to a baseline that does not match', () => {
    const d = engine.compute('a.ts', 'a\nb\nc\n', 'a\nB\nc\n');
    expect(() => applyHunkToBaseline('a\nZ\nc\n', d.hunks[0])).toThrow(PatchConflictError);
  });

  it('reverts a hunk inside the current file', () => {
    const d = engine.compute('a.ts', 'a\nb\nc\n', 'a\nB\nc\nd\n');
    expect(revertHunkInCurrent('a\nB\nc\nd\n', d.hunks[1])).toBe('a\nB\nc\n');
    expect(revertHunkInCurrent('a\nB\nc\nd\n', d.hunks[0])).toBe('a\nb\nc\nd\n');
  });

  it('re-locates a hunk after lines were inserted above it (unique match)', () => {
    const d = engine.compute('a.ts', 'a\nb\nc\n', 'a\nB\nc\n');
    const shifted = 'new1\nnew2\na\nB\nc\n';
    expect(revertHunkInCurrent(shifted, d.hunks[0])).toBe('new1\nnew2\na\nb\nc\n');
  });

  it('reports ambiguity instead of guessing', () => {
    const d = engine.compute('a.ts', 'ctx\nx\nend\n', 'ctx\ny\nend\n');
    // context is gone and the proposed line now occurs twice: refuse to pick one
    expect(() => revertHunkInCurrent('q\ny\ny\nr\n', d.hunks[0])).toThrow(/more than one/);
  });

  it('reports ambiguity when the block and its context occur twice', () => {
    const d = engine.compute('a.ts', 'ctx\nx\nend\n', 'ctx\ny\nend\n');
    expect(() => revertHunkInCurrent('top\nctx\ny\nend\nctx\ny\nend\n', d.hunks[0])).toThrow(/more than one/);
  });

  it('falls back to the block alone when its context is gone and the block is unique', () => {
    const d = engine.compute('a.ts', 'ctx\nx\nend\n', 'ctx\ny\nend\n');
    expect(revertHunkInCurrent('q\ny\nr\n', d.hunks[0])).toBe('q\nx\nr\n');
  });

  it('reports not-found when the proposed text is gone', () => {
    const d = engine.compute('a.ts', 'a\nb\n', 'a\nB\n');
    expect(() => revertHunkInCurrent('a\nsomething else\n', d.hunks[0])).toThrow(PatchConflictError);
  });

  it('can split the calculate() example into independently reviewable hunks', () => {
    const d = engine.compute('c.ts', original, proposed);
    expect(d.hunks.length).toBeGreaterThanOrEqual(1);
    // accepting every hunk reproduces the proposal, rejecting every hunk reproduces the original
    let base = original;
    for (const h of d.hunks) base = applyHunkToBaseline(base, h);
    expect(base).toBe(proposed);
  });
});

describe('hunk placement matches VS Code (blank-line runs)', () => {
  it('two deletions separated by a blank line become one block, placed as high as possible', () => {
    // the screenshot case: a blank line and a typed line removed between blank lines
    const base = ['RANGE = 200', '', 'typed', '', '', 'def main():'].join('\n') + '\n';
    const cur = ['RANGE = 200', '', '', 'def main():'].join('\n') + '\n';
    const d = engine.compute('t.py', base, cur);
    expect(d.hunks).toHaveLength(1);
    expect(d.hunks[0]).toMatchObject({ oldStart: 2, oldLines: 2, newStart: 2, newLines: 0, originalText: '\ntyped\n' });
  });

  it('an inserted blank line in a run of blanks sits at the top of the run', () => {
    const d = engine.compute('t.py', 'a\n\n\nb\n', 'a\n\n\n\nb\n');
    expect(d.hunks).toHaveLength(1);
    expect(d.hunks[0]).toMatchObject({ newStart: 2, newLines: 1, oldStart: 2 });
  });

  it('a block of functions inserted between blank lines ends on a blank line, like VS Code draws it', () => {
    // the screenshot case: the Keep / Undo row stood one line too high (hunk at 7-18 instead of 8-19)
    const head = ['def hello():', '    return 1', '', '', 'def add():', '    return 2', ''];
    const added = ['', 'def multiply():', '    return 3', '', '', 'def is_even():', '    return 4', '', '', 'def clamp():', '    return 5', ''];
    const tail = ['', '# main', 'if __name__ == "__main__":', '    print(hello())'];
    const base = [...head, ...tail].join('\n') + '\n';
    const cur = [...head, ...added, ...tail].join('\n') + '\n';
    const d = engine.compute('t.py', base, cur);
    expect(d.hunks).toHaveLength(1);
    expect(d.hunks[0]).toMatchObject({ oldStart: 8, oldLines: 0, newStart: 8, newLines: 12 });
    expect(applyHunkToBaseline(base, d.hunks[0])).toBe(cur);
  });

  it('compaction never changes the result: applying all hunks gives the new text', () => {
    const pairs: [string, string][] = [
      ['a\n\nb\n\n\nc\n', 'a\nb\n\nc\n'],
      ['\n\n\n', '\n'],
      ['x\ny\nx\ny\n', 'x\ny\n'],
      ['1\n2\n\n\n3\n', '1\n\n2\n\n3\n\n'],
      ['a\n\n\nb\n', 'a\n\nx\n\ny\n\n\nb\n'],
      ['f\n  a\n\nz\n', 'f\n  a\n\n  b\n\nz\n'],
    ];
    for (const [a, b] of pairs) {
      let t = a;
      for (const h of [...engine.compute('f', a, b).hunks].reverse()) t = applyHunkToBaseline(t, h); // bottom-up
      expect(t).toBe(b);
    }
  });
});
