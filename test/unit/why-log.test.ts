import { describe, expect, it } from 'vitest';
import { WhyLog } from '../../src/utils/why-log';

const mk = (max?: number) => {
  const lines: string[] = [];
  const log = new WhyLog({ info: (m) => lines.push(m), warn() {}, error() {} }, max);
  return { log, lines };
};

describe('WhyLog', () => {
  it('logs a subject once per state, and again when the state changes', () => {
    const { log, lines } = mk();
    log.note('a.py', 'deleted:wait', 'wait');
    log.note('a.py', 'deleted:wait', 'wait again');
    log.note('a.py', 'deleted:list', 'listed');
    expect(lines).toEqual(['[why] wait', '[why] listed']);
  });

  it('forget() lets the same state be logged again (a file deleted, restored, deleted)', () => {
    const { log, lines } = mk();
    log.note('a.py', 'deleted:list', 'first');
    log.forget('a.py');
    log.note('a.py', 'deleted:list', 'second');
    expect(lines).toEqual(['[why] first', '[why] second']);
  });

  it('keeps at most maxSubjects, dropping the oldest, and an update does not evict anything', () => {
    const { log, lines } = mk(2);
    log.note('a', 's', 'a1');
    log.note('b', 's', 'b1');
    log.note('b', 't', 'b2'); // update of a known subject
    log.note('a', 's', 'a again'); // still remembered
    log.note('c', 's', 'c1'); // evicts "a"
    log.note('a', 's', 'a forgotten');
    expect(lines).toEqual(['[why] a1', '[why] b1', '[why] b2', '[why] c1', '[why] a forgotten']);
  });
});
