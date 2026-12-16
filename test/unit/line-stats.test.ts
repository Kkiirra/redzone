import { describe, expect, it } from 'vitest';
import { lineStats, totalLineStats } from '../../src/ui/line-stats';

describe('lineStats', () => {
  it('shows both sides, or only the one that has lines', () => {
    expect(lineStats(3, 2)).toBe('+3 −2');
    expect(lineStats(3, 0)).toBe('+3');
    expect(lineStats(0, 2)).toBe('−2');
    expect(lineStats(0, 0)).toBe('');
  });

  it('adds up the files', () => {
    expect(totalLineStats([{ additions: 300, deletions: 80 }, { additions: 12, deletions: 7 }])).toBe('+312 −87');
    expect(totalLineStats([])).toBe('');
  });
});
