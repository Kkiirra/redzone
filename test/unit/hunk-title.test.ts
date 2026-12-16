import { describe, expect, it } from 'vitest';
import { hunkTitle } from '../../src/diff/hunk-title';

const title = (originalText: string, proposedText: string) => hunkTitle({ originalText, proposedText });

describe('hunkTitle', () => {
  it('shows the new code for an addition', () => {
    expect(title('', '  const x = 1;\n  const y = 2;\n')).toBe('const x = 1;');
  });

  it('shows the new code for a replacement, not the old one', () => {
    expect(title('oldName();\n', 'newName();\n')).toBe('newName();');
  });

  it('shows the removed code with a minus for a deletion', () => {
    expect(title('  oldName();\n', '')).toBe('− oldName();');
  });

  it('skips lines like "}" when a better one follows', () => {
    expect(title('', '}\nreturn value;\n')).toBe('return value;');
    expect(title('}\nlegacy();\n', '')).toBe('− legacy();');
  });

  it('falls back to a bare bracket when there is nothing else', () => {
    expect(title('', '  }\n')).toBe('}');
  });

  it('shows the new code even when only the spacing changed', () => {
    expect(title('if (a) {\n', 'if (a)  {\n')).toBe('if (a)  {');
  });

  it('names changes that have no code in them', () => {
    expect(title('', '\n\n')).toBe('(blank lines)');
    expect(title('\n', '')).toBe('(blank lines)');
  });
});
