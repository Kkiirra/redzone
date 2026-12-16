import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AttributionPolicy } from '../../src/core/attribution';
import { ReviewManager } from '../../src/core/review-manager';
import { DEFAULT_CONFIG, ReviewConfig, ReviewHooks } from '../../src/types/review-session';

/** Attribution for tests of the review core itself: whatever is written was written by the agent. */
export function agentOwnsEverything(): AttributionPolicy {
  return { eventsSeen: 0, reset() {}, ingest() {}, noteUserSave() {}, classify: () => 'claude' };
}

export interface Fixture {
  root: string;
  spill: string;
  manager: ReviewManager;
  config: ReviewConfig;
  write(rel: string, content: string | Buffer): void;
  read(rel: string): string;
  exists(rel: string): boolean;
  remove(rel: string): void;
  /** Report a fs event for these files and wait until the model reflects the disk. */
  sync(...rels: string[]): Promise<void>;
  cleanup(): Promise<void>;
}

export async function makeFixture(
  files: Record<string, string | Buffer> = {},
  overrides: Partial<ReviewConfig> = {},
  hooks?: ReviewHooks,
): Promise<Fixture> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'review-test-'));
  const root = path.join(base, 'ws');
  const spill = path.join(base, 'spill');
  fs.mkdirSync(root, { recursive: true });
  const config: ReviewConfig = { ...DEFAULT_CONFIG, debounceMs: 5, ...overrides };
  const abs = (rel: string) => path.join(root, ...rel.split('/'));
  const write = (rel: string, content: string | Buffer) => {
    fs.mkdirSync(path.dirname(abs(rel)), { recursive: true });
    fs.writeFileSync(abs(rel), content);
  };
  for (const [rel, c] of Object.entries(files)) write(rel, c);
  const manager = new ReviewManager({ getConfig: () => config, spillDir: spill, hooks, attribution: agentOwnsEverything() });
  return {
    root,
    spill,
    manager,
    config,
    write,
    read: (rel) => fs.readFileSync(abs(rel), 'utf8'),
    exists: (rel) => fs.existsSync(abs(rel)),
    remove: (rel) => fs.rmSync(abs(rel), { force: true, recursive: true }),
    async sync(...rels) {
      for (const r of rels) manager.notifyPathEvent(abs(r));
      await manager.flush();
    },
    async cleanup() {
      await manager.dispose();
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}
