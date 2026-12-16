import * as fs from 'fs';
import { SnapshotStorage } from '../storage/snapshot-storage';
import { Logger, ReviewConfig } from '../types/review-session';
import { hashText, mapLimit, readTextFile, removeFile, SkipReason, writeTextFile } from '../utils/file-utils';
import { dirExcludedBy, matchesAny, toAbsolute } from '../utils/path-utils';
import { IgnoreRules } from './ignore-rules';

export interface BaselineMeta {
  /** false: the file was created after the session started. */
  exists: boolean;
  hash?: string;
  size: number;
  /** Bumped whenever the baseline changes (accept, reset). */
  version: number;
}

export interface SkipInfo {
  reason: SkipReason;
  detail?: string;
  /** The file already existed (but was unreviewable) when the session started. */
  atBaseline?: boolean;
}

const MAX_RECORDED_SKIPS = 5000;
const WALK_CONCURRENCY = 8;
/** A cached stat is trusted only if the file was modified this long before we read it (like git's racy rule). */
const RACY_WINDOW_MS = 2000;

interface StatStamp {
  mtimeMs: number;
  size: number;
  readAt: number;
}

/** Owns the baseline ("original") of every eligible file. Contents live in SnapshotStorage, only metadata here. */
export class SnapshotManager {
  private readonly meta = new Map<string, BaselineMeta>();
  private versionCounter = 0;
  private savedVersions = 0;
  /** Files that were looked at but can't be reviewed (binary, too large, ...), with the reason. */
  readonly skipped = new Map<string, SkipInfo>();
  /** Directories pruned by exclude patterns or .gitignore during scans, with the reason. */
  readonly excludedDirs = new Map<string, string>();
  /** mtime and size of the last read per file, so a rescan can skip unchanged files. */
  private readonly stamps = new Map<string, StatStamp>();
  readonly ignoreRules: IgnoreRules;

  /** Settings that decide what is reviewed stay fixed for the whole session. */
  private readonly excludePatterns: string[];
  private readonly maxFileSize: number;

  constructor(
    readonly root: string,
    private readonly storage: SnapshotStorage,
    config: ReviewConfig,
    private readonly logger: Logger,
  ) {
    this.excludePatterns = [...config.excludePatterns];
    this.maxFileSize = config.maxFileSize;
    this.ignoreRules = new IgnoreRules(root, config.respectGitignore);
  }

  // Eligibility
  excludedBy(rel: string): string | undefined {
    return matchesAny(rel, this.excludePatterns);
  }

  /** Why a path is or isn't reviewed, in words. */
  explain(rel: string): string {
    const pattern = this.exclusionOf(rel);
    if (pattern) return `excluded by pattern "${pattern}"`;
    if (!this.meta.get(rel)?.exists && this.ignoreRules.ignores(rel)) return 'ignored by .gitignore';
    const s = this.skipped.get(rel);
    if (s) return `skipped: ${s.reason}${s.detail ? ` (${s.detail})` : ''}`;
    return this.meta.has(rel) ? 'reviewed' : 'not tracked';
  }

  private excludedDirOf(rel: string): string | undefined {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) {
      const p = dirExcludedBy(parts.slice(0, i).join('/'), this.excludePatterns);
      if (p) return p;
    }
    return undefined;
  }

  exclusionOf(rel: string): string | undefined {
    return this.excludedBy(rel) ?? this.excludedDirOf(rel);
  }

  isExcluded(rel: string): boolean {
    return this.exclusionOf(rel) !== undefined;
  }

  /** Should a file with no baseline be ignored (.gitignore)? Files with a baseline are always reviewed. */
  async isIgnoredUntracked(rel: string): Promise<boolean> {
    if (!this.ignoreRules.enabled) return false;
    await this.ignoreRules.ensureAncestors(rel);
    return this.ignoreRules.ignores(rel);
  }

  recordSkip(rel: string, info: SkipInfo): void {
    const prev = this.skipped.get(rel);
    if (prev || this.skipped.size < MAX_RECORDED_SKIPS) {
      this.skipped.set(rel, { ...info, atBaseline: info.atBaseline ?? prev?.atBaseline });
    }
  }

  get maxSize(): number {
    return this.maxFileSize;
  }

  // Scanning
  /** Walk `startRel` ('' for the root) and return candidate files, skipping excluded and ignored directories. */
  async listFiles(startRel: string, signal?: AbortSignal): Promise<string[]> {
    const patterns = this.excludePatterns;
    const rules = this.ignoreRules;
    const files: string[] = [];
    await rules.ensureAncestors(startRel ? `${startRel}/x` : 'x');
    if (startRel && rules.ignores(startRel, true)) return files;

    const visit = async (rel: string, queue: string[]): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(toAbsolute(this.root, rel), { withFileTypes: true });
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') this.logger.warn(`Cannot read directory "${rel || '.'}": ${code ?? e}`);
        return;
      }
      await rules.loadDir(rel);
      for (const ent of entries) {
        const childRel = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          const by = dirExcludedBy(childRel, patterns) ?? (rules.ignores(childRel, true) ? '.gitignore' : undefined);
          if (by) {
            if (this.excludedDirs.size < MAX_RECORDED_SKIPS) this.excludedDirs.set(childRel, by);
          } else {
            queue.push(childRel);
          }
        } else if (!matchesAny(childRel, patterns) && !rules.ignores(childRel)) {
          files.push(childRel);
        }
      }
    };

    const queue: string[] = [startRel];
    let active = 0;
    await new Promise<void>((resolve) => {
      const pump = () => {
        while (!signal?.aborted && active < WALK_CONCURRENCY && queue.length) {
          const dir = queue.shift()!;
          active++;
          void visit(dir, queue).finally(() => {
            active--;
            pump();
          });
        }
        if (active === 0 && (queue.length === 0 || signal?.aborted)) resolve();
      };
      pump();
    });
    return files;
  }

  async captureInitial(signal?: AbortSignal): Promise<{ captured: number; skipped: number }> {
    const files = await this.listFiles('', signal);
    let captured = 0;
    await mapLimit(files, 16, async (rel) => {
      if (signal?.aborted) return;
      if (await this.captureFile(rel, true)) captured++;
    });
    return { captured, skipped: this.skipped.size };
  }

  /** Take a file's current content as its baseline. True if it was captured. */
  async captureFile(rel: string, atBaseline = false): Promise<boolean> {
    const r = await readTextFile(toAbsolute(this.root, rel), this.maxFileSize);
    if (r.kind === 'ok') {
      await this.storage.set(rel, r.content);
      this.meta.set(rel, { exists: true, hash: r.hash, size: r.size, version: ++this.versionCounter });
      this.skipped.delete(rel);
      this.recordStamp(rel, r);
      return true;
    }
    if (r.kind === 'skip') {
      this.recordSkip(rel, { reason: r.reason, detail: r.detail, atBaseline });
      this.logger.info(`Skipping "${rel}": ${r.reason}${r.detail ? ` (${r.detail})` : ''}`);
    }
    return false;
  }

  // Stat stamps
  recordStamp(rel: string, r: { mtimeMs: number; size: number; readAt: number }): void {
    this.stamps.set(rel, { mtimeMs: r.mtimeMs, size: r.size, readAt: r.readAt });
  }

  forgetStamp(rel: string): void {
    this.stamps.delete(rel);
  }

  /** True when mtime and size prove the file is unchanged since the last read. */
  async isUnchangedSinceLastRead(rel: string): Promise<boolean> {
    const s = this.stamps.get(rel);
    if (!s || s.readAt - s.mtimeMs < RACY_WINDOW_MS) return false;
    try {
      const st = await fs.promises.lstat(toAbsolute(this.root, rel));
      return st.isFile() && st.mtimeMs === s.mtimeMs && st.size === s.size;
    } catch {
      return false;
    }
  }

  // Baseline access
  hasBaseline(rel: string): boolean {
    return this.meta.has(rel);
  }

  baselineMeta(rel: string): BaselineMeta | undefined {
    return this.meta.get(rel);
  }

  /** Baseline text, undefined if the file didn't exist then. */
  async getBaseline(rel: string): Promise<string | undefined> {
    const m = this.meta.get(rel);
    if (!m || !m.exists) return undefined;
    const content = await this.storage.get(rel);
    if (content === undefined) throw new Error(`Snapshot for "${rel}" is missing from storage`);
    return content;
  }

  // Reviewed versions
  /** Keep a text of a reviewed file. Returns its key, or undefined if it couldn't be kept. */
  async saveVersion(rel: string, text: string): Promise<string | undefined> {
    try {
      const key = `reviewed#${++this.savedVersions}`;
      await this.storage.set(key, text);
      return key;
    } catch (e) {
      this.logger.warn(`Could not keep a version of "${rel}": ${e}`);
      return undefined;
    }
  }

  readVersion(key: string): Promise<string | undefined> {
    return this.storage.get(key);
  }

  hasVersion(key: string): boolean {
    return this.storage.has(key);
  }

  dropVersion(key: string): Promise<void> {
    return this.storage.delete(key);
  }

  trackedPaths(): string[] {
    return [...this.meta.keys()];
  }

  registerNew(rel: string): void {
    if (!this.meta.has(rel)) this.meta.set(rel, { exists: false, size: 0, version: ++this.versionCounter });
  }

  /** Replace the baseline (on accept). `undefined` means the file doesn't exist. */
  async setBaseline(rel: string, content: string | undefined): Promise<void> {
    if (content === undefined) {
      await this.storage.delete(rel);
      this.meta.set(rel, { exists: false, size: 0, version: ++this.versionCounter });
    } else {
      await this.storage.set(rel, content);
      this.meta.set(rel, {
        exists: true,
        hash: hashText(content),
        size: Buffer.byteLength(content),
        version: ++this.versionCounter,
      });
    }
  }

  /** Write the baseline back to disk, or delete the file if it had none. */
  async restore(rel: string): Promise<void> {
    const abs = toAbsolute(this.root, rel);
    const content = await this.getBaseline(rel);
    if (content === undefined) await removeFile(abs);
    else await writeTextFile(abs, content);
  }

  async clear(): Promise<void> {
    this.meta.clear();
    this.skipped.clear();
    this.excludedDirs.clear();
    this.stamps.clear();
    await this.storage.clear();
  }

  stats() {
    return { ...this.storage.stats(), tracked: this.meta.size, skipped: this.skipped.size };
  }
}

