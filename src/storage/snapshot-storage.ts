import * as fs from 'fs';
import * as path from 'path';
import { sha1 } from '../utils/hash';

/** Where baseline file contents live. Swappable so storage can move to disk (or elsewhere) later. */
export interface SnapshotStorage {
  get(key: string): Promise<string | undefined>;
  set(key: string, content: string): Promise<void>;
  delete(key: string): Promise<void>;
  has(key: string): boolean;
  clear(): Promise<void>;
  stats(): { entries: number; memoryBytes: number; spilledBytes: number };
}

interface Entry {
  bytes: number;
  memory?: string;
  file?: string;
}

/**
 * Keeps contents in memory until `memoryBudgetBytes` is reached, then spills new
 * contents to files in `spillDir` and reads them back on demand.
 */
export class TieredSnapshotStorage implements SnapshotStorage {
  private readonly entries = new Map<string, Entry>();
  private memoryBytes = 0;
  private spilledBytes = 0;
  private counter = 0;
  private dirReady = false;

  constructor(
    private readonly spillDir: string,
    private readonly memoryBudgetBytes: number,
  ) {}

  async get(key: string): Promise<string | undefined> {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (e.memory !== undefined) return e.memory;
    return fs.promises.readFile(e.file!, 'utf8');
  }

  async set(key: string, content: string): Promise<void> {
    await this.delete(key);
    const bytes = Buffer.byteLength(content);
    const entry: Entry = { bytes };
    if (this.memoryBytes + bytes <= this.memoryBudgetBytes) {
      entry.memory = content;
      this.memoryBytes += bytes;
    } else {
      if (!this.dirReady) {
        await fs.promises.mkdir(this.spillDir, { recursive: true });
        this.dirReady = true;
      }
      entry.file = path.join(this.spillDir, `${sha1(key).slice(0, 16)}-${this.counter++}.snap`);
      await fs.promises.writeFile(entry.file, content, 'utf8');
      this.spilledBytes += bytes;
    }
    this.entries.set(key, entry);
  }

  async delete(key: string): Promise<void> {
    const e = this.entries.get(key);
    if (!e) return;
    this.entries.delete(key);
    if (e.memory !== undefined) this.memoryBytes -= e.bytes;
    if (e.file) {
      this.spilledBytes -= e.bytes;
      await fs.promises.rm(e.file, { force: true });
    }
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  async clear(): Promise<void> {
    this.entries.clear();
    this.memoryBytes = 0;
    this.spilledBytes = 0;
    if (this.dirReady) {
      await fs.promises.rm(this.spillDir, { recursive: true, force: true });
      this.dirReady = false;
    }
  }

  stats() {
    return { entries: this.entries.size, memoryBytes: this.memoryBytes, spilledBytes: this.spilledBytes };
  }
}
