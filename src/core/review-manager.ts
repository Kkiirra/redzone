import * as fs from 'fs';
import * as path from 'path';
import { ChangedFile, OpResult, ResolvedFile } from '../types/changed-file';
import { AgentEvent, AttributionPolicy } from './attribution';
import { Logger, nullLogger, ReviewConfig, ReviewHooks, SessionInfo } from '../types/review-session';
import { TieredSnapshotStorage } from '../storage/snapshot-storage';
import { sessionDirName } from '../storage/spill-sessions';
import { debounce, Debounced } from '../utils/debounce';
import { mapLimit } from '../utils/file-utils';
import { blobText, findGitDir, lastCheckout } from '../utils/git';
import { toRelative } from '../utils/path-utils';
import { WhyLog } from '../utils/why-log';
import { ChangeObserver } from './change-observer';
import { OwnWrites } from './own-writes';
import { PathLock } from './path-lock';
import { AcceptAllResult, RejectAllResult, ReviewActions } from './review-actions';
import { ChangeEvent, compareTreeOrder, ReviewState } from './review-state';
import { SessionManager } from './session-manager';
import { SnapshotManager } from './snapshot-manager';

const NO_SESSION: OpResult = { ok: false, kind: 'error', message: 'No active review session.' };

export interface ReviewManagerDeps {
  getConfig: () => ReviewConfig;
  /** Where snapshot contents spill to disk (a subfolder per session). */
  spillDir: string;
  logger?: Logger;
  hooks?: ReviewHooks;
  /** Tells the agent's changes from everyone else's. */
  attribution: AttributionPolicy;
  /** Test hook: delay before an unattributed change is re-judged. */
  recheckMs?: number;
  /** Called when a change was ignored because the agent did not make it. */
  onAbsorbed?: (rel: string) => void;
}

/** Coordinates a review session. No VS Code dependencies: the extension feeds it file events and renders its state. */
export class ReviewManager {
  readonly state = new ReviewState();
  readonly session = new SessionManager();
  private snapshots?: SnapshotManager;
  private observer?: ChangeObserver;
  private actions?: ReviewActions;
  private readonly logger: Logger;
  private readonly why: WhyLog;
  /** Paths with an unprocessed file event, and when the first one arrived. */
  private queued = new Map<string, number>();
  private readonly scheduleFlush: Debounced<[]>;
  private flushChain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: ReviewManagerDeps) {
    this.logger = deps.logger ?? nullLogger;
    this.why = new WhyLog(this.logger);
    this.scheduleFlush = debounce(
      () => void this.flush(),
      () => this.deps.getConfig().debounceMs,
      // keeps the list live while the agent writes, without work per event
      () => Math.max(1000, this.deps.getConfig().debounceMs * 4),
    );
  }

  // Observation
  onDidChange(listener: (e: ChangeEvent) => void): () => void {
    return this.state.onDidChange(listener);
  }

  get active(): boolean {
    return this.session.isActive;
  }
  get root(): string | undefined {
    return this.session.workspaceRoot;
  }
  info(): SessionInfo & { pending: number; resolved: number } {
    return { ...this.session.info(), pending: this.state.pendingCount, resolved: this.state.resolved.size };
  }
  getPending(): ChangedFile[] {
    return this.state.pending();
  }
  getResolved(): ResolvedFile[] {
    return this.state.resolvedFiles();
  }
  getEntry(rel: string): ChangedFile | undefined {
    return this.state.entries.get(rel);
  }
  /** Does the file have a snapshot (so it can be shown in the review view without changes)? */
  isReviewable(rel: string): boolean {
    return this.session.isActive && !!this.snapshots?.baselineMeta(rel)?.exists;
  }
  explain(rel: string): string {
    return this.snapshots?.explain(rel) ?? 'no active session';
  }
  skippedFiles(): [string, string][] {
    return [...(this.snapshots?.skipped.entries() ?? [])].map(([p, s]) => [p, `${s.reason}${s.detail ? ` (${s.detail})` : ''}`]);
  }
  snapshotStats() {
    return this.snapshots?.stats();
  }
  /** Baseline text for the diff editor; '' if the file didn't exist. */
  async getBaselineText(rel: string): Promise<string> {
    return (await this.snapshots?.getBaseline(rel)) ?? '';
  }

  /** Text of a kept version; undefined once it's gone (session reset or ended). */
  async getVersionText(key: string): Promise<string | undefined> {
    return this.snapshots?.readVersion(key);
  }
  hasVersion(key: string): boolean {
    return !!this.snapshots?.hasVersion(key);
  }

  /** The log was cleared: once-per-state diagnostics get written again when they next apply. */
  resetLogMemory(): void {
    this.why.clear();
  }

  // Lifecycle
  async startSession(root: string): Promise<{ captured: number; skipped: number }> {
    const config = this.deps.getConfig();
    if (!config.enabled) throw new Error('Redzone is disabled in settings.');
    const signal = this.session.begin(root);
    this.why.clear();
    this.state.emit([], true);
    try {
      const storage = new TieredSnapshotStorage(
        path.join(this.deps.spillDir, sessionDirName(Date.now(), process.pid)),
        config.snapshotMemoryBudget,
      );
      this.snapshots = new SnapshotManager(root, storage, config, this.logger);
      this.deps.attribution.reset(root);
      const lock = new PathLock((rel, ranMs, waitedMs) =>
        this.logger.info(`[perf] "${rel}": ran ${ranMs} ms after waiting ${waitedMs} ms`),
      );
      const ownWrites = new OwnWrites();
      this.observer = new ChangeObserver(this.snapshots, this.state, lock, ownWrites, this.logger, {
        policy: this.deps.attribution,
        recheckMs: this.deps.recheckMs,
        onAbsorbed: this.deps.onAbsorbed,
        why: this.why,
      });
      this.actions = new ReviewActions(this.snapshots, this.state, this.observer, lock, ownWrites, this.deps.hooks);
      const t0 = Date.now();
      const result = await this.snapshots.captureInitial(signal);
      if (signal.aborted) throw new Error('Session start was cancelled.');
      this.session.filesSnapshotted = result.captured;
      this.session.filesSkipped = result.skipped;
      this.session.activate();
      this.logger.info(
        `Session started: ${result.captured} files captured, ${result.skipped} skipped, ` +
          `${this.snapshots.excludedDirs.size} directories excluded (${Date.now() - t0} ms).`,
      );
      for (const [p, why] of this.skippedFiles().slice(0, 50)) this.logger.info(`  skipped ${p}: ${why}`);
      this.state.emit([], true);
      // events that came in during the scan are handled now, against the finished baseline
      if (this.queued.size) this.scheduleFlush();
      return result;
    } catch (e) {
      await this.teardown();
      throw e;
    }
  }

  async finishSession(): Promise<void> {
    await this.teardown();
    this.logger.info('Session finished.');
  }

  /** Take the current disk state as the new baseline and drop all review progress. */
  async resetSession(): Promise<void> {
    if (!this.session.isActive || !this.actions) return;
    await this.flush();
    await this.actions.forgetReviewed();
    await this.actions.acceptAll(undefined, false);
    this.state.hunkCounts.clear();
    this.state.emit([], true);
    this.logger.info('Session reset: current files are the new baseline.');
  }

  private async teardown(): Promise<void> {
    this.scheduleFlush.cancel();
    this.queued.clear();
    this.observer?.dispose();
    this.observer = undefined;
    this.actions = undefined;
    this.session.end();
    const snaps = this.snapshots;
    this.snapshots = undefined;
    this.state.clear();
    try {
      await snaps?.clear();
    } catch (e) {
      this.logger.warn(`Failed to clean up snapshot storage: ${e}`);
    }
    this.state.emit([], true);
  }

  async dispose(): Promise<void> {
    await this.teardown();
  }

  /** Feed a tool-use notification from the agent. */
  ingestAgentEvent(e: AgentEvent): void {
    this.deps.attribution.ingest(e);
  }

  /** A branch was checked out: what git rewrote isn't the agent's. Settle waiting and queued changes now. */
  async noteBranchSwitch(): Promise<void> {
    if (!this.session.isActive) return;
    this.deps.attribution.noteBranchSwitch?.();
    await this.flush();
    await this.observer?.recheckNow();
    await this.settleCheckout();
  }

  /**
   * A checkout during a Bash call looks like that call's work, so git's rewrites were listed as the agent's.
   * Take them back out: a listed file whose baseline is the old commit's text and whose content is the new
   * commit's text was changed by the switch alone.
   */
  private async settleCheckout(): Promise<void> {
    const root = this.root;
    const snaps = this.snapshots;
    const observer = this.observer;
    const gitDir = root ? findGitDir(root) : undefined;
    if (!root || !snaps || !observer || !gitDir || this.state.entries.size === 0) return;
    let checkout = lastCheckout(gitDir);
    if (!checkout) {
      await new Promise((r) => setTimeout(r, 300)); // .git/HEAD is written just before the reflog line
      checkout = lastCheckout(gitDir);
    }
    if (!checkout) return;
    const { from, to } = checkout;
    let settled = 0;
    await mapLimit([...this.state.entries.values()], 8, async (entry) => {
      try {
        const current = entry.status === 'deleted' ? undefined : entry.diff.currentContent;
        const [oldText, newText] = await Promise.all([blobText(root, from, entry.path), blobText(root, to, entry.path)]);
        if (newText !== current || (await snaps.getBaseline(entry.path)) !== oldText) return;
        await snaps.setBaseline(entry.path, current);
        await observer.evaluate(entry.path);
        settled++;
      } catch (e) {
        this.logger.warn(`Could not settle "${entry.path}" after the branch switch: ${e}`);
      }
    });
    if (settled) this.logger.info(`Branch switch: ${settled} file(s) rewritten by git taken out of the review`);
  }

  /** The user saved `rel` in an editor: the write that follows is theirs. */
  noteUserSave(rel: string): void {
    this.deps.attribution.noteUserSave(rel);
  }

  /** Run after the save's file event: unlist a write that turned out to be yours. */
  async reconsiderUserSave(rel: string): Promise<void> {
    await this.observer?.reconsiderUserSave(rel);
  }

  // File system events
  /** Feed a raw file event. Cheap; the work is debounced. */
  notifyPathEvent(absPath: string): void {
    if (this.session.isInactive) {
      this.why.note('session', 'inactive', 'file events are ignored: no review session is running');
      return;
    }
    if (!this.queued.has(absPath)) this.queued.set(absPath, Date.now());
    if (this.session.isActive) this.scheduleFlush();
  }

  /** Process all queued events now. */
  flush(): Promise<void> {
    this.scheduleFlush.cancel();
    this.flushChain = this.flushChain.then(() => this.doFlush()).catch((e) => this.logger.error(`Flush failed: ${e}`));
    return this.flushChain;
  }

  private async doFlush(): Promise<void> {
    if (!this.session.isActive || !this.snapshots || !this.observer || !this.root) return;
    const events = this.queued;
    if (events.size === 0) return;
    this.queued = new Map();
    const paths = [...events.keys()];
    const observer = this.observer;
    const snaps = this.snapshots;
    const root = this.root;
    await this.state.batch(async () => {
      // .gitignore files first, so files created in the same burst get filtered by them
      const isIgnoreFile = (abs: string) => path.basename(abs) === '.gitignore';
      const ignoreFiles = paths.filter(isIgnoreFile);
      for (const abs of ignoreFiles) {
        const rel = toRelative(root, abs);
        if (rel && !snaps.isExcluded(rel)) await snaps.ignoreRules.reload(rel);
      }
      await mapLimit(paths, 8, async (abs) => {
        try {
          await this.processPath(abs, events.get(abs));
        } catch (e) {
          this.logger.error(`Failed to process change for "${path.basename(abs)}": ${e instanceof Error ? e.message : e}`);
        }
      });
      if (ignoreFiles.length) {
        // newly ignored files that were listed as added drop out of the review
        const added = this.state.pending().filter((f) => f.status === 'added').map((f) => f.path);
        await mapLimit(added, 8, (p) => observer.evaluate(p));
      }
      observer.updateRenames();
    });
  }

  private async processPath(abs: string, eventAt?: number): Promise<void> {
    const snaps = this.snapshots;
    const observer = this.observer;
    const root = this.root;
    if (!snaps || !observer || !root) return;
    const rel = toRelative(root, abs);
    if (rel === undefined) return; // outside the workspace
    const pattern = snaps.exclusionOf(rel);
    if (pattern) {
      this.why.note(`exclude:${pattern}`, '', `paths matching "${pattern}" are not reviewed (e.g. "${rel}")`);
      return;
    }

    let st: fs.Stats | undefined;
    try {
      st = await fs.promises.lstat(abs);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw e;
    }

    if (!st) {
      if (snaps.hasBaseline(rel) || this.state.entries.has(rel)) {
        await observer.evaluate(rel, { eventAt }); // a known file, nothing below it to scan
        return;
      }
      // probably a deleted directory: everything known below it is affected
      this.why.note(rel, 'gone-dir', `"${rel}" is gone and was never a reviewed file: treated as a deleted directory`);
      const prefix = `${rel}/`;
      const affected: string[] = [];
      for (const p of snaps.trackedPaths()) if (p.startsWith(prefix)) affected.push(p);
      for (const p of this.state.entries.keys()) if (p.startsWith(prefix) && !snaps.hasBaseline(p)) affected.push(p);
      await mapLimit(affected, 8, (p) => observer.evaluate(p, { eventAt }));
    } else if (st.isDirectory()) {
      const files = await snaps.listFiles(rel, this.session.signal);
      await mapLimit(files, 8, (f) => observer.evaluate(f));
    } else {
      await observer.evaluate(rel);
    }
  }

  /** Re-inspect every tracked file and find new ones. */
  async refresh(): Promise<void> {
    if (!this.session.isActive || !this.snapshots || !this.observer) return;
    await this.flush();
    const snaps = this.snapshots;
    const observer = this.observer;
    const files = new Set(await snaps.listFiles('', this.session.signal));
    for (const p of snaps.trackedPaths()) files.add(p);
    await this.state.batch(async () => {
      await mapLimit([...files], 16, (f) => observer.evaluate(f, { trustStat: true }));
      observer.updateRenames();
    });
  }

  // Review operations
  acceptFile(rel: string): Promise<OpResult> {
    return this.act((a) => a.acceptFile(rel), NO_SESSION);
  }
  rejectFile(rel: string, force = false): Promise<OpResult> {
    return this.act((a) => a.rejectFile(rel, force), NO_SESSION);
  }
  restoreVersion(rel: string, key: string): Promise<OpResult> {
    return this.act((a) => a.restoreVersion(rel, key), NO_SESSION);
  }
  acceptHunk(rel: string, hunkId: string): Promise<OpResult> {
    return this.act((a) => a.acceptHunk(rel, hunkId), NO_SESSION);
  }
  rejectHunk(rel: string, hunkId: string, force = false): Promise<OpResult> {
    return this.act((a) => a.rejectHunk(rel, hunkId, force), NO_SESSION);
  }
  acceptAll(only?: readonly string[]): Promise<AcceptAllResult> {
    return this.act((a) => a.acceptAll(only), { accepted: 0, failed: [] });
  }
  rejectAll(force = false, only?: readonly string[]): Promise<RejectAllResult> {
    return this.act((a) => a.rejectAll(force, only), { rejected: 0, conflicts: [], errors: [] });
  }

  /** Run a review action. Pending file events are applied first, so it works on what is on disk. */
  private async act<T>(run: (actions: ReviewActions) => Promise<T>, withoutSession: T): Promise<T> {
    await this.settled();
    const actions = this.session.isActive ? this.actions : undefined;
    return actions ? run(actions) : withoutSession;
  }

  private async settled(): Promise<void> {
    if (this.queued.size > 0) await this.flush();
    else await this.flushChain;
  }

  // Navigation helpers
  /** Next pending file after `rel` in tree order, wrapping around; undefined if none. */
  nextPending(rel?: string, direction: 1 | -1 = 1): string | undefined {
    const paths = this.getPending().map((f) => f.path);
    if (paths.length === 0) return undefined;
    if (rel === undefined) return direction === 1 ? paths[0] : paths[paths.length - 1];
    if (direction === 1) return paths.find((p) => compareTreeOrder(p, rel) > 0) ?? paths[0];
    return [...paths].reverse().find((p) => compareTreeOrder(p, rel) < 0) ?? paths[paths.length - 1];
  }
}
