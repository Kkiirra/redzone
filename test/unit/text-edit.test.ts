import { describe, expect, it } from 'vitest';
import { hasMixedEol, minimalEdit } from '../../src/utils/text-edit';

const apply = (before: string, e: { start: number; end: number; text: string }) => before.slice(0, e.start) + e.text + before.slice(e.end);

describe('minimalEdit', () => {
  const cases: [string, string][] = [
    ['a\nb\nc\n', 'a\nB\nc\n'],
    ['a\nc\n', 'a\nb\nc\n'],
    ['a\nb\nc\n', 'a\nc\n'],
    ['', 'new\n'],
    ['old\n', ''],
    ['same', 'same'],
    ['x\nx\nx\n', 'x\nx\n'],
    ['😀 a\n', '😁 a\n'], // differs inside a surrogate pair
    ['a😀', 'a😁'],
  ];
  for (const [before, after] of cases) {
    it(`turns ${JSON.stringify(before)} into ${JSON.stringify(after)} exactly`, () => {
      const e = minimalEdit(before, after);
      expect(apply(before, e)).toBe(after);
    });
  }

  it('touches only the changed region', () => {
    const e = minimalEdit('1\n2\n3\n4\n5\n', '1\n2\nTHREE\n4\n5\n');
    expect(e).toEqual({ start: 4, end: 5, text: 'THREE' });
  });
});

describe('hasMixedEol', () => {
  it('detects mixes but not uniform endings', () => {
    expect(hasMixedEol('a\nb\n')).toBe(false);
    expect(hasMixedEol('a\r\nb\r\n')).toBe(false);
    expect(hasMixedEol('a\r\nb\n')).toBe(true);
    expect(hasMixedEol('a\rb\n')).toBe(true);
    expect(hasMixedEol('no newline')).toBe(false);
  });
});
