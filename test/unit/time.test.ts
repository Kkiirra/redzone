import { describe, expect, it } from 'vitest';
import { formatTime, formatTimeOrDate } from '../../src/utils/time';

describe('time formatting', () => {
  const at = new Date(2026, 11, 11, 9, 5, 7).getTime();

  it('is 24-hour with leading zeros', () => {
    expect(formatTime(at)).toBe('09:05:07');
    expect(formatTime(new Date(2026, 11, 11, 18, 40, 0).getTime())).toBe('18:40:00');
  });

  it('adds the date only for another day', () => {
    expect(formatTimeOrDate(at, new Date(2026, 11, 11, 23, 0, 0).getTime())).toBe('09:05:07');
    expect(formatTimeOrDate(at, new Date(2026, 11, 12, 1, 0, 0).getTime())).toBe('Dec 11, 09:05:07');
  });
});
