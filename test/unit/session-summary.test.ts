import { describe, expect, it } from 'vitest';
import { describeSession } from '../../src/ui/session-summary';

describe('describeSession', () => {
  it('says when the session started and what the snapshot holds', () => {
    const startedAt = new Date(2026, 11, 11, 14, 32, 5).getTime();
    expect(describeSession({ startedAt, filesSnapshotted: 340, filesSkipped: 3 })).toBe(
      'Started 14:32:05. 340 files snapshotted, 3 skipped (binary / too large / unreadable).',
    );
  });

  it('copes with a session that has no start time yet', () => {
    expect(describeSession({ filesSnapshotted: 0, filesSkipped: 0 })).toBe('0 files snapshotted, 0 skipped (binary / too large / unreadable).');
  });
});
