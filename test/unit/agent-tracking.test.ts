import { describe, expect, it } from 'vitest';
import { AgentTracking } from '../../src/agent/agent-tracking';

function make() {
  let t = 1_000_000;
  const tracking = new AgentTracking(() => {}, () => t);
  return { tracking, advance: (ms: number) => (t += ms) };
}

describe('the "Claude Code is not reporting its edits" warning', () => {
  it('does not fire for a branch switch: hundreds of changes at once are one burst', () => {
    const { tracking, advance } = make();
    let warned = false;
    for (let i = 0; i < 300; i++) {
      warned = tracking.noteIgnored() || warned;
      advance(2);
    }
    expect(warned).toBe(false);
  });

  it('fires when ignored changes keep coming separately and the agent never reports', () => {
    const { tracking, advance } = make();
    const results = [0, 1, 2].map(() => {
      advance(10_000);
      return tracking.noteIgnored();
    });
    expect(results).toEqual([false, false, true]);
  });

  it('does not fire once the agent has reported something', () => {
    const { tracking, advance } = make();
    tracking.activity.reset('/ws');
    tracking.activity.ingest({ t: 1, ev: 'pre', tool: 'Bash', id: 'x', cwd: '/ws' });
    const results = [0, 1, 2, 3].map(() => {
      advance(10_000);
      return tracking.noteIgnored();
    });
    expect(results.some(Boolean)).toBe(false);
  });
});
