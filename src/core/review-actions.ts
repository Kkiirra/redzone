import { applyHunkToBaseline, PatchConflictError, revertHunkInCurrent } from '../diff/diff-hunk';
import { DiffHunk } from '../diff/diff-types';
import { ChangedFile, FileVersion, OpResult } from '../types/changed-file';
import { ReviewHooks } from '../types/review-session';
import { ReadResult, readTextFile, writeTextFile } from '../utils/file-utils';
import { toAbsolute } from '../utils/path-utils';
import { ChangeObserver } from './change-observer';
import { conflict, failure, notPending } from './op-results';
import { OwnWrites } from './own-writes';
import { PathLock } from './path-lock';
import { ReviewState } from './review-state';
import { SnapshotManager } from './snapshot-manager';

/** How many versions of a reviewed file are kept. */
export const MAX_VERSIONS = 5;

type PathResult = { path: string; result: OpResult };
export interface AcceptAllResult { accepted: number; failed: PathResult[] }
export interface RejectAllResult { rejected: number; conflicts: PathResult[]; errors: PathResult[] }

/** The hash to compare with `currentHash`: undefined for a deleted file, a marker for one we cannot read. */
function hashOnDisk(read: ReadResult): string | undefined {
  if (read.kind === 'ok') return read.hash;
  return read.kind === 'missing' ? undefined : '<unreadable>';
}

/**
 * Accept and reject, per file, per hunk or in bulk. Accept only moves the baseline. Reject writes the
 * file, but re-reads it first: if it changed since review or has unsaved edits, it reports a conflict
 * instead (unless forced).
 */
interface LineCounts {
  additions: number;
  deletions: number;
}

export class ReviewActions {
  constructor(
    private readonly snapshots: SnapshotManager,
    private readonly state: ReviewState,
    private readonly observer: ChangeObserver,
    private readonly lock: PathLock,
    private readonly ownWrites: OwnWrites,
    private readonly hooks: ReviewHooks = {},
  ) {}

  // Accept
  acceptFile(rel: string): Promise<OpResult> {
    return this.lock.run(rel, () => this.acceptFileLocked(rel)).catch(failure);
  }

  /** `keepHistory` is false for a reset, which empties the Reviewed list anyway. */
  private async acceptFileLocked(rel: string, keepHistory = true): Promise<OpResult> {
    const entry = this.state.entries.get(rel);
    if (!entry) return notPending(rel);
    // Accept what the reviewer sees: the unsaved buffer if there is one, else the last read from disk.
    // Anything newer on disk comes back as a fresh change below.
    const deleted = entry.status === 'deleted';
    const unsaved = deleted ? undefined : this.hooks.getUnsavedContent?.(this.absolute(rel));
    const wasText = deleted && keepHistory ? await this.snapshots.getBaseline(rel) : undefined; // gone with the baseline below
    await this.snapshots.setBaseline(rel, deleted ? undefined : (unsaved ?? entry.diff.currentContent));
    if (keepHistory) await this.markResolved(entry, 'accepted', { wasText });
    this.state.entries.delete(rel);
    // With unsaved text accepted, the disk is behind until you save, so inspecting now would see a
    // difference that isn't real.
    if (unsaved === undefined) await this.observer.inspectLocked(rel);
    this.state.emit([rel]);
    return { ok: true };
  }

  acceptHunk(rel: string, hunkId: string): Promise<OpResult> {
    return this.lock
      .run(rel, async () => {
        const entry = this.state.entries.get(rel);
        if (!entry) return notPending(rel);
        if (entry.status !== 'modified') return this.acceptFileLocked(rel);
        const hunk = entry.diff.hunks.find((h) => h.id === hunkId);
        if (!hunk) return conflict('hunk-not-found', 'This hunk no longer exists; the file has changed.');

        const baseline = await this.snapshots.getBaseline(rel);
        try {
          await this.snapshots.setBaseline(rel, applyHunkToBaseline(baseline ?? '', hunk));
        } catch (e) {
          if (e instanceof PatchConflictError) return conflict('patch-not-found', e.message);
          throw e;
        }
        this.countHunk(rel, 'accepted', hunk);
        await this.observer.inspectLocked(rel);
        await this.finishHunkOperation(entry);
        return { ok: true } as OpResult;
      })
      .catch(failure);
  }

  // Reject
  rejectFile(rel: string, force = false): Promise<OpResult> {
    return this.lock.run(rel, () => this.rejectFileLocked(rel, force)).catch(failure);
  }

  private async rejectFileLocked(rel: string, force: boolean): Promise<OpResult> {
    const entry = this.state.entries.get(rel);
    if (!entry) return notPending(rel);
    const abs = this.absolute(rel);
    if (!force) {
      const onDisk = await readTextFile(abs, this.snapshots.maxSize);
      const blocked = await this.overwriteConflict(rel, abs, entry, hashOnDisk(onDisk));
      if (blocked) return blocked;
    }

    const original = await this.snapshots.getBaseline(rel);
    if (original !== undefined) this.ownWrites.remember(rel, original);
    const current = entry.status === 'modified' ? entry.diff.currentContent : undefined;
    const wroteViaEditor = original !== undefined && current !== undefined && (await this.hooks.writeText?.(abs, current, original));
    if (!wroteViaEditor) await this.snapshots.restore(rel);

    await this.markResolved(entry, 'rejected', { wasText: entry.diff.currentContent }); // what an undone new file was
    this.state.entries.delete(rel);
    await this.observer.inspectLocked(rel);
    this.state.emit([rel]);
    return { ok: true };
  }

  /** Why the file can't be overwritten: changed since review, or has unsaved edits. */
  private async overwriteConflict(rel: string, abs: string, entry: ChangedFile, diskHash: string | undefined): Promise<OpResult | undefined> {
    if (diskHash !== entry.currentHash) {
      await this.observer.inspectLocked(rel); // refresh, so the user sees what changed
      return conflict('changed-since-inspected', `"${rel}" changed after it was last reviewed. Nothing was overwritten.`);
    }
    if (this.hooks.isDirty?.(abs)) return conflict('unsaved-editor', `"${rel}" has unsaved changes in an editor.`);
    return undefined;
  }

  rejectHunk(rel: string, hunkId: string, force = false): Promise<OpResult> {
    return this.lock
      .run(rel, async () => {
        const entry = this.state.entries.get(rel);
        if (!entry) return notPending(rel);
        if (entry.status !== 'modified') return this.rejectFileLocked(rel, force);
        const hunk = entry.diff.hunks.find((h) => h.id === hunkId);
        if (!hunk) return conflict('hunk-not-found', 'This hunk no longer exists; the file has changed.');

        const abs = this.absolute(rel);
        const maxSize = this.snapshots.maxSize;
        const onDisk = await readTextFile(abs, maxSize);
        if (onDisk.kind !== 'ok') {
          await this.observer.inspectLocked(rel);
          return conflict('changed-since-inspected', `"${rel}" is no longer readable as a text file.`);
        }
        if (!force) {
          const blocked = await this.overwriteConflict(rel, abs, entry, onDisk.hash);
          if (blocked) return blocked;
        }

        let patched: string;
        try {
          patched = revertHunkInCurrent(onDisk.content, hunk);
        } catch (e) {
          if (!(e instanceof PatchConflictError)) throw e;
          await this.observer.inspectLocked(rel);
          return conflict(e.reason === 'ambiguous' ? 'patch-ambiguous' : 'patch-not-found', e.message);
        }
        // compare-and-swap: the file mustn't have been written while the patch was computed
        const again = await readTextFile(abs, maxSize);
        if (again.kind !== 'ok' || again.hash !== onDisk.hash) {
          await this.observer.inspectLocked(rel);
          return conflict('changed-since-inspected', `"${rel}" was modified while the change was being undone.`);
        }

        this.ownWrites.remember(rel, patched);
        if (!(await this.hooks.writeText?.(abs, onDisk.content, patched))) await writeTextFile(abs, patched);
        this.countHunk(rel, 'rejected', hunk);
        await this.observer.inspectLocked(rel);
        await this.finishHunkOperation(entry);
        return { ok: true } as OpResult;
      })
      .catch(failure);
  }

  // Bulk
  async acceptAll(only?: readonly string[], keepHistory = true): Promise<AcceptAllResult> {
    const failed: PathResult[] = [];
    let accepted = 0;
    await this.state.batch(async () => {
      for (const path of this.targets(only)) {
        const result = await this.lock.run(path, () => this.acceptFileLocked(path, keepHistory)).catch(failure);
        if (result.ok) accepted++;
        else failed.push({ path, result });
      }
    });
    return { accepted, failed };
  }

  async rejectAll(force = false, only?: readonly string[]): Promise<RejectAllResult> {
    const conflicts: PathResult[] = [];
    const errors: PathResult[] = [];
    let rejected = 0;
    await this.state.batch(async () => {
      for (const path of this.targets(only)) {
        const result = await this.rejectFile(path, force);
        if (result.ok) rejected++;
        else if (result.kind === 'conflict') conflicts.push({ path, result });
        else errors.push({ path, result });
      }
    });
    return { rejected, conflicts, errors };
  }

  // Bookkeeping
  private targets(only?: readonly string[]): string[] {
    return only ? only.filter((p) => this.state.entries.has(p)) : this.state.pending().map((e) => e.path);
  }

  private absolute(rel: string): string {
    return toAbsolute(this.snapshots.root, rel);
  }

  private countHunk(rel: string, decision: 'accepted' | 'rejected', hunk: DiffHunk): void {
    const counts = this.state.hunkCounts.get(rel) ?? { accepted: 0, rejected: 0, additions: 0, deletions: 0 };
    counts[decision]++;
    counts.additions += hunk.newLines;
    counts.deletions += hunk.oldLines;
    this.state.hunkCounts.set(rel, counts);
  }

  /** After a hunk operation: if nothing is left to review, record the file as resolved. */
  private async finishHunkOperation(previous: ChangedFile): Promise<void> {
    if (!this.state.entries.has(previous.path)) {
      const counts = this.state.hunkCounts.get(previous.path);
      // every hunk, the last one too, is already counted
      await this.markResolved(previous, counts?.accepted ? 'accepted' : 'rejected', { lines: counts ?? previous });
    }
    this.state.emit([previous.path]);
  }

  /** Nothing is left to review: record it and keep the file as it was left as its newest reviewed version. */
  private async markResolved(
    entry: ChangedFile,
    decision: 'accepted' | 'rejected',
    { lines = this.totalLines(entry), wasText }: { lines?: LineCounts; wasText?: string } = {},
  ): Promise<void> {
    this.state.hunkCounts.delete(entry.path);
    const now = Date.now();
    const versions = await this.keepVersion(entry, decision, now, wasText);
    this.state.resolved.set(entry.path, {
      path: entry.path,
      status: entry.status,
      decision,
      additions: lines.additions,
      deletions: lines.deletions,
      resolvedAt: now,
      versions,
    });
  }

  /**
   * Put the file as it was left at the front of its kept versions, dropping the oldest beyond the limit.
   * That's the baseline, unless no file is left (kept deletion, undone new file): then `wasText`, so it
   * can be brought back.
   */
  private async keepVersion(entry: ChangedFile, decision: FileVersion['decision'], at: number, wasText?: string): Promise<FileVersion[]> {
    const gone = (entry.status === 'deleted' && decision === 'accepted') || (entry.status === 'added' && decision === 'rejected');
    const text = gone ? wasText : await this.snapshots.getBaseline(entry.path).catch(() => undefined);
    const key = text === undefined ? undefined : await this.snapshots.saveVersion(entry.path, text);
    const version: FileVersion = { decision, at, key, ...(gone ? { gone } : {}) };
    const versions = [version, ...(this.state.resolved.get(entry.path)?.versions ?? [])];
    await this.dropVersions(versions.splice(MAX_VERSIONS));
    return versions;
  }

  /** Put a kept version back on disk. It becomes the baseline, so nothing is pending afterwards. */
  restoreVersion(rel: string, key: string): Promise<OpResult> {
    return this.lock.run(rel, () => this.restoreVersionLocked(rel, key)).catch(failure);
  }

  private async restoreVersionLocked(rel: string, key: string): Promise<OpResult> {
    const text = await this.snapshots.readVersion(key);
    if (text === undefined) return { ok: false, kind: 'not-found', message: 'This version is no longer available.' };
    const abs = this.absolute(rel);
    const onDisk = await readTextFile(abs, this.snapshots.maxSize);

    this.ownWrites.remember(rel, text);
    const wroteViaEditor = onDisk.kind === 'ok' && (await this.hooks.writeText?.(abs, onDisk.content, text));
    if (!wroteViaEditor) await writeTextFile(abs, text);
    await this.snapshots.setBaseline(rel, text);

    this.state.entries.delete(rel);
    this.state.hunkCounts.delete(rel);
    await this.observer.inspectLocked(rel);
    this.state.emit([rel]);
    return { ok: true };
  }

  /** Empty the Reviewed list and free the versions it kept. */
  async forgetReviewed(): Promise<void> {
    const all = [...this.state.resolved.values()].flatMap((f) => f.versions);
    this.state.resolved.clear();
    await this.dropVersions(all);
  }

  private async dropVersions(versions: FileVersion[]): Promise<void> {
    for (const v of versions) if (v.key) await this.snapshots.dropVersion(v.key);
  }

  /** The whole file: hunks already resolved plus the ones still pending. */
  private totalLines(entry: ChangedFile): LineCounts {
    const done = this.state.hunkCounts.get(entry.path);
    return { additions: (done?.additions ?? 0) + entry.additions, deletions: (done?.deletions ?? 0) + entry.deletions };
  }
}
