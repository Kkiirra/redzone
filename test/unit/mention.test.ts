import { describe, expect, it } from 'vitest';
import { formatMention, selectionLines, worthSending } from '../../src/utils/mention';

describe('formatMention', () => {
  it('writes a file, a line and a range the way Claude Code does', () => {
    expect(formatMention('src/a.ts')).toBe('@src/a.ts');
    expect(formatMention('src/a.ts', { start: 7, end: 7 })).toBe('@src/a.ts#7');
    expect(formatMention('src/a.ts', { start: 5, end: 10 })).toBe('@src/a.ts#5-10');
  });

  it('puts the lines in order and never below line 1', () => {
    expect(formatMention('a.ts', { start: 10, end: 5 })).toBe('@a.ts#5-10');
    expect(formatMention('a.ts', { start: 0, end: 0 })).toBe('@a.ts#1');
  });

  it('has no text for a path Claude Code would misread', () => {
    expect(formatMention('docs/C#/notes.md')).toBeUndefined();
    expect(formatMention('say "hi".txt', { start: 1, end: 2 })).toBeUndefined();
    expect(formatMention('')).toBeUndefined();
  });
});

describe('selectionLines', () => {
  it('counts 1-based lines', () => {
    expect(selectionLines({ line: 4 }, { line: 9, character: 3 })).toEqual({ start: 5, end: 10 });
  });

  it('leaves out a last line that is selected only up to its start (whole-line selections)', () => {
    expect(selectionLines({ line: 4 }, { line: 10, character: 0 })).toEqual({ start: 5, end: 10 });
  });

  it('keeps a single line even when the selection ends at column 0', () => {
    expect(selectionLines({ line: 4 }, { line: 4, character: 0 })).toEqual({ start: 5, end: 5 });
  });
});

describe('worthSending', () => {
  it('ignores a word, an identifier or a slip of the mouse', () => {
    expect(worthSending('')).toBe(false);
    expect(worthSending('health')).toBe(false);
    expect(worthSending('  getUser  ')).toBe(false); // 7 characters once the edges are cut
  });

  it('accepts ten characters or more, whatever the line count', () => {
    expect(worthSending('0123456789')).toBe(true);
    expect(worthSending('a\nb\nc\nd\ne\nf')).toBe(true);
    expect(worthSending('         123456789         ')).toBe(false);
  });
});
