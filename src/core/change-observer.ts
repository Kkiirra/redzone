import { DiffEngine } from '../diff/diff-engine';
import { ChangedFile } from '../types/changed-file';
import { Logger } from '../types/review-session';
import { readTextFile } from '../utils/file-utils';
import { toAbsolute } from '../utils/path-utils';
import { WhyLog } from '../utils/why-log';
import { AttributionPolicy } from './attribution';
import { GateDecision, judgeChange } from './attribution-gate';
import { OwnWrites } from './own-writes';
import { PathLock } from './path-lock';
import { ReviewState } from './review-state';
import { SnapshotManager } from './snapshot-manager';

/** How long a change of unknown author waits before it is judged again. */
const DEFAULT_RECHECK_MS = 2300;

const VERDICTS: Record<GateDecision['action'], string> = {
  list: 'made by the agent, listed',
  wait: 'author not known yet, looking again shortly',
  adopt: 'not made by the agent, taken as the new original',
  fold: 'not made by the agent, merged into the original around the pending changes',
};

/**
 * Keeps the review model in sync with the disk. Duplicate and out-of-order events are fine: the disk
 * wins, and a newer request for a path replaces an older one.
 */
export class ChangeObserver {
  private readonly engine = new DiffEngine();
  private readonly generations = new Map<string, number>();
  private readonly rechecks = new Map<string, { timer: NodeJS.Timeout; at: number }>();
  /** The pending entry before the agent's last listed write, so `reconsiderUserSave` can take that write back out. */
  private readonly listed = new Map<string, { hash: string; before: ChangedFile | undefined }>();
  private disposed = false;

  constructor(
    private readonly snapshots: SnapshotManager,
    private readonly state: ReviewState,
    private readonly lock: PathLock,
    private readonly ownWrites: OwnWrites,
    private readonly logger: Logger,
    private readonly options: {
      policy: AttributionPolicy;
      recheckMs?: number;
      /** A change was ignored because the agent did not make it. */
      onAbsorbed?: (rel: string) => void;
      /** Diagnostics: why a file is or is not listed. */
      why: WhyLog;
    },
  ) {}

  dispose(): void {
    this.disposed = true;
    this.rechecks.forEach((r) => clearTimeout(r.timer));
    this.rechecks.clear();
  }

  /**
   * Inspect one file. `trustStat` skips files whose mtime and size say they haven't changed. `eventAt`
   * dates a deletion, since a deleted file has no mtime.
   */
  async evaluate(rel: string, opts: { trustStat?: boolean; eventAt?: number } = {}): Promise<void> {
    const generation = (this.generations.get(rel) ?? 0) + 1;
    this.generations.set(rel, generation);
    await this.lock.run(rel, async () => {
      if (this.generations.get(rel) !== generation) return; // a newer request for this path is queued
      if (opts.trustStat && (await this.snapshots.isUnchangedSinceLastRead(rel))) return;
      await this.inspectLocked(rel, opts.eventAt);
    });
  }

  /** The inspection itself; the caller holds the path's lock. */
  async inspectLocked(rel: string, eventAt?: number): Promise<void> {
    if (this.disposed) return;
    const snaps = this.snapshots;
    if (snaps.isExcluded(rel)) return this.dropEntry(rel);
    if (!snaps.baselineMeta(rel)?.exists && (await snaps.isIgnoredUntracked(rel))) {
      const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '.';
      this.options.why.note(`gitignore:${dir}`, '', `new files in "${dir}/" are ignored by .gitignore (e.g. "${rel}")`);
      return this.dropEntry(rel);
    }

    const read = await readTextFile(toAbsolute(snaps.root, rel), snaps.maxSize);
    if (this.disposed) return;
    if (read.kind === 'ok') snaps.recordStamp(rel, read);
    else snaps.forgetStamp(rel);
    this.ownWrites.settle(rel, read.kind === 'ok' ? read.hash : undefined);

    if (read.kind === 'missing') return this.inspectDeleted(rel, eventAt ?? Date.now());
    this.options.why.forget(rel); // it exists (again): a later deletion is news
    if (read.kind === 'skip') {
      // logged once per path and reason: an agent rebuilding binaries would flood the log
      if (snaps.skipped.get(rel)?.reason !== read.reason) {
        this.logger.info(`Not reviewing "${rel}": ${read.reason}${read.detail ? ` (${read.detail})` : ''}`);
      }
      snaps.recordSkip(rel, { reason: read.reason, detail: read.detail });
      return this.dropEntry(rel);
    }
    return this.inspectPresent(rel, read);
  }

  private async inspectDeleted(rel: string, deletedAt: number): Promise<void> {
    const meta = this.snapshots.baselineMeta(rel);
    if (!meta?.exists) {
      this.options.why.note(rel, 'deleted:new', `"${rel}" deleted, not listed: it did not exist at session start`);
      return this.dropEntry(rel); // created and removed again: nothing to review
    }
    const existing = this.state.entries.get(rel);
    if (existing?.status === 'deleted' && existing.baselineVersion === meta.version) return;

    const baseline = await this.snapshots.getBaseline(rel);
    const handled = await this.applyGate(rel, deletedAt, undefined, undefined, meta.version, existing, baseline);
    if (!handled) this.setEntry(rel, this.engine.compute(rel, baseline, undefined), undefined, meta.version, this.sessionFor(rel, deletedAt, existing));
  }

  private async inspectPresent(rel: string, read: { content: string; hash: string; mtimeMs: number; ctimeMs: number }): Promise<void> {
    const snaps = this.snapshots;
    let meta = snaps.baselineMeta(rel);
    if (!meta) {
      if (snaps.skipped.get(rel)?.atBaseline) {
        // Existed before the session but was unreviewable (too large, binary). Take it as the baseline:
        // calling it new would make Reject delete it.
        await snaps.captureFile(rel, true);
        this.logger.info(`"${rel}" became reviewable but has no original; using its current content as baseline.`);
        return this.dropEntry(rel);
      }
      snaps.registerNew(rel);
      meta = snaps.baselineMeta(rel)!;
    }
    snaps.skipped.delete(rel);
    // A copied or moved-in file keeps the original's mtime, which can fall inside an old agent call.
    // ctime can't be set back, so use it for files that weren't there at session start.
    const writtenAt = meta.exists ? read.mtimeMs : Math.max(read.mtimeMs, read.ctimeMs);

    if (meta.exists && meta.hash === read.hash) return this.dropEntry(rel); // back at the baseline
    const existing = this.state.entries.get(rel);
    if (existing?.currentHash === read.hash && existing.baselineVersion === meta.version) return; // duplicate event

    const baseline = await snaps.getBaseline(rel);
    const diff = this.engine.compute(rel, baseline, read.content);
    if (this.disposed) return;
    if (!diff.hasChanges) return this.dropEntry(rel);
    const handled = await this.applyGate(rel, writtenAt, read.content, read.hash, meta.version, existing, baseline);
    if (handled) return;
    this.setEntry(rel, diff, read.hash, meta.version, this.sessionFor(rel, writtenAt, existing));
    this.listed.set(rel, { hash: read.hash, before: existing });
  }

  /**
   * You saved `rel` in an editor. The file event can beat the save event, and during a Bash or MCP call
   * the write then gets listed as the agent's. Now that the save is known, judge it again and take your
   * write back out. A write the agent really made stays.
   */
  reconsiderUserSave(rel: string): Promise<void> {
    return this.lock.run(rel, async () => {
      const last = this.listed.get(rel);
      if (this.disposed || !last || this.state.entries.get(rel)?.currentHash !== last.hash) return;
      const read = await readTextFile(toAbsolute(this.snapshots.root, rel), this.snapshots.maxSize);
      if (read.kind !== 'ok' || read.hash !== last.hash) return; // changed again: the normal path judges it
      const meta = this.snapshots.baselineMeta(rel);
      if (!meta) return;
      const baseline = await this.snapshots.getBaseline(rel);
      if (!(await this.applyGate(rel, read.mtimeMs, read.content, read.hash, meta.version, last.before, baseline))) return;
      if (!last.before) this.dropEntry(rel); // nothing was pending before the write: nothing is now
      this.logger.info(`"${rel}": the change was listed as the agent's before your save was known; it is yours, taken out of the review`);
    });
  }

  /** Apply the attribution verdict. True means the change was handled here and must not be listed as is. */
  private async applyGate(
    rel: string,
    mtimeMs: number,
    nextContent: string | undefined,
    nextHash: string | undefined,
    version: number,
    existing: ChangedFile | undefined,
    baseline: string | undefined,
  ): Promise<boolean> {
    const decision = judgeChange({
      policy: this.options.policy,
      isOwnWrite: this.ownWrites.isOwn(rel, nextHash),
      rel,
      mtimeMs,
      existing,
      nextContent,
      baseline,
    });
    const deleted = nextContent === undefined;
    if (deleted || decision.action === 'wait') {
      const what = deleted ? 'deleted' : 'changed';
      this.options.why.note(rel, `${what}:${decision.action}`, `"${rel}" ${what}: ${VERDICTS[decision.action]}`);
    }
    switch (decision.action) {
      case 'list':
        if (!this.ownWrites.isOwn(rel, nextHash)) this.noteListed(rel, mtimeMs, deleted);
        return false;
      case 'wait':
        this.scheduleRecheck(rel, mtimeMs);
        return true;
      case 'adopt':
        await this.snapshots.setBaseline(rel, nextContent);
        // An open review diff shows the baseline on its left, so tell it even when the file has no entry
        // (a branch switch changes files you already reviewed).
        this.state.emit([rel]);
        this.logger.info(`Not an agent change, adopted as baseline: "${rel}"`);
        this.options.onAbsorbed?.(rel);
        return true;
      case 'fold': {
        if (decision.baseline !== baseline) await this.snapshots.setBaseline(rel, decision.baseline);
        const newVersion = this.snapshots.baselineMeta(rel)?.version ?? version;
        const diff = this.engine.compute(rel, decision.baseline, nextContent);
        if (diff.hasChanges) this.setEntry(rel, diff, nextHash, newVersion, existing?.sessionId);
        else this.dropEntry(rel);
        this.logger.info(`Folded a non-agent change into "${rel}"`);
        return true;
      }
    }
  }

  /** Log why a change is listed as the agent's, to trace wrong attributions. */
  private noteListed(rel: string, mtimeMs: number, deleted: boolean): void {
    const reason = this.options.policy.explain?.(rel, mtimeMs) ?? 'the agent made it';
    this.options.why.note(rel, `listed:${reason}`, `"${rel}" ${deleted ? 'deleted' : 'changed'}: listed, made by ${reason}`);
  }

  /** Judge all files still waiting for their author now (a branch switch settled it). */
  recheckNow(): Promise<void> {
    const waiting = [...this.rechecks.entries()];
    waiting.forEach(([, r]) => clearTimeout(r.timer));
    this.rechecks.clear();
    return Promise.all(
      waiting.map(([rel, r]) => this.evaluate(rel, { eventAt: r.at }).catch((e) => this.logger.error(`Recheck of "${rel}" failed: ${e}`))),
    ).then(() => undefined);
  }

  /** Judge `rel` again later. `at` is when the change happened; a deletion can't tell. */
  private scheduleRecheck(rel: string, at: number): void {
    if (this.rechecks.has(rel)) return;
    const timer = setTimeout(() => {
      this.rechecks.delete(rel);
      if (!this.disposed) void this.evaluate(rel, { eventAt: at }).catch((e) => this.logger.error(`Recheck of "${rel}" failed: ${e}`));
    }, this.options.recheckMs ?? DEFAULT_RECHECK_MS);
    this.rechecks.set(rel, { timer, at });
  }

  /** The session that wrote this change; an unclaimed write keeps the one it had. */
  private sessionFor(rel: string, mtimeMs: number, existing: ChangedFile | undefined): string | undefined {
    return this.options.policy.sessionOf?.(rel, mtimeMs) ?? existing?.sessionId;
  }

  private setEntry(rel: string, diff: ChangedFile['diff'], hash: string | undefined, version: number, sessionId?: string): void {
    delete diff.originalContent; // the snapshot store has it; no need for a second copy
    this.state.entries.set(rel, {
      path: rel,
      status: diff.status,
      additions: diff.additions,
      deletions: diff.deletions,
      diff,
      currentHash: hash,
      baselineVersion: version,
      sessionId,
      updatedAt: Date.now(),
    });
    this.state.emit([rel]);
  }

  private dropEntry(rel: string): void {
    this.listed.delete(rel);
    if (this.state.entries.delete(rel)) this.state.emit([rel]);
  }

  /** Mark a deleted and an added file with identical content as a rename (display only). */
  updateRenames(): void {
    const baselineHashes = new Map<string, string | undefined>();
    for (const e of this.state.entries.values()) {
      if (e.status === 'deleted') baselineHashes.set(e.path, this.snapshots.baselineMeta(e.path)?.hash);
    }
    const touched = this.state.recomputeRenames(baselineHashes);
    if (touched.length) this.state.emit(touched);
  }
}
