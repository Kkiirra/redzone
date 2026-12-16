import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeStaleSessions, sessionDirName } from '../../src/storage/spill-sessions';

describe('removeStaleSessions', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spill-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const make = (name: string) => {
    fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, name, 'x.snap'), 'x');
    return name;
  };
  const now = Date.parse('2026-12-15T09:00:00Z');

  it('keeps the sessions of live windows and removes those of processes that are gone', async () => {
    const live = make(sessionDirName(now - 1000, 111));
    const dead = make(sessionDirName(now - 1000, 222));
    await removeStaleSessions(dir, now, (pid) => pid === 111);
    expect(fs.readdirSync(dir)).toEqual([live]);
    expect(dead).not.toBe(live);
  });

  it('a directory of an older version (no process recorded) goes only when it is more than a day old', async () => {
    const recent = make(`session-${(now - 3600_000).toString(36)}`);
    make(`session-${(now - 2 * 86_400_000).toString(36)}`);
    await removeStaleSessions(dir, now, () => false);
    expect(fs.readdirSync(dir)).toEqual([recent]);
  });

  it('leaves anything it did not create, and a missing folder is fine', async () => {
    make('notes');
    await removeStaleSessions(dir, now, () => false);
    expect(fs.readdirSync(dir)).toEqual(['notes']);
    await expect(removeStaleSessions(path.join(dir, 'nope'))).resolves.toBeUndefined();
  });
});
