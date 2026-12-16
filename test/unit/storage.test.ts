import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { TieredSnapshotStorage } from '../../src/storage/snapshot-storage';

describe('TieredSnapshotStorage', () => {
  it('keeps small content in memory and spills beyond the budget', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spill-'));
    const s = new TieredSnapshotStorage(path.join(dir, 's'), 10);
    await s.set('a', '12345');
    await s.set('b', '1234567890');
    expect(s.stats()).toMatchObject({ entries: 2, memoryBytes: 5, spilledBytes: 10 });
    expect(await s.get('a')).toBe('12345');
    expect(await s.get('b')).toBe('1234567890');
    await s.set('a', 'xx'); // replace
    expect(await s.get('a')).toBe('xx');
    expect(s.stats().memoryBytes).toBe(2);
    await s.delete('b');
    expect(s.stats().spilledBytes).toBe(0);
    await s.clear();
    expect(fs.existsSync(path.join(dir, 's'))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
