import { EventEmitter } from 'events';
import { ChangedFile, ResolvedFile } from '../types/changed-file';

/** Tree order: at each level, sub-directories before files, then alphabetical. */
export function compareTreeOrder(a: string, b: string): number {
  const pa = a.split('/');
  const pb = b.split('/');
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i] === pb[i]) continue;
    const aIsFile = i === pa.length - 1;
    const bIsFile = i === pb.length - 1;
    if (aIsFile !== bIsFile) return aIsFile ? 1 : -1;
    return pa[i].localeCompare(pb[i]);
  }
  return pa.length - pb.length;
}

export interface ChangeEvent {
  /** Files whose review state changed. Empty with `session: true` means a session-level change. */
  paths: string[];
  session?: boolean;
}

interface HunkCounts {
  accepted: number;
  rejected: number;
  additions: number;
  deletions: number;
}

/** In-memory review model: data and change notifications, no I/O. */
export class ReviewState {
  readonly entries = new Map<string, ChangedFile>();
  readonly resolved = new Map<string, ResolvedFile>();
  /** Per-file hunk decisions and the lines they covered, used to total a file once its last hunk is resolved. */
  readonly hunkCounts = new Map<string, HunkCounts>();

  private readonly emitter = new EventEmitter();
  private batchDepth = 0;
  private batched = new Set<string>();
  private batchedSession = false;

  onDidChange(listener: (e: ChangeEvent) => void): () => void {
    this.emitter.on('change', listener);
    return () => this.emitter.off('change', listener);
  }

  emit(paths: string[], session = false): void {
    if (this.batchDepth > 0) {
      paths.forEach((p) => this.batched.add(p));
      this.batchedSession ||= session;
      return;
    }
    this.emitter.emit('change', { paths, session } satisfies ChangeEvent);
  }

  /** Merge all notifications raised inside `fn` into one event. */
  async batch<T>(fn: () => Promise<T>): Promise<T> {
    this.batchDepth++;
    try {
      return await fn();
    } finally {
      this.batchDepth--;
      if (this.batchDepth === 0 && (this.batched.size > 0 || this.batchedSession)) {
        const paths = [...this.batched];
        const session = this.batchedSession;
        this.batched = new Set();
        this.batchedSession = false;
        this.emit(paths, session);
      }
    }
  }

  pending(): ChangedFile[] {
    return [...this.entries.values()].sort((a, b) => compareTreeOrder(a.path, b.path));
  }

  resolvedFiles(): ResolvedFile[] {
    return [...this.resolved.values()].sort((a, b) => compareTreeOrder(a.path, b.path));
  }

  get pendingCount(): number {
    return this.entries.size;
  }

  /** Pair deleted and added files with identical content so a move shows as a rename. Display only. */
  recomputeRenames(deletedHashes: Map<string, string | undefined>): string[] {
    const touched: string[] = [];
    const byHash = new Map<string, string[]>();
    for (const e of this.entries.values()) {
      delete e.renamedFrom;
      delete e.renamedTo;
    }
    for (const e of this.entries.values()) {
      if (e.status !== 'deleted') continue;
      const h = deletedHashes.get(e.path);
      if (h) byHash.set(h, [...(byHash.get(h) ?? []), e.path]);
    }
    for (const e of this.entries.values()) {
      if (e.status !== 'added' || !e.currentHash) continue;
      const candidates = byHash.get(e.currentHash);
      const from = candidates?.shift();
      if (from) {
        e.renamedFrom = from;
        const del = this.entries.get(from);
        if (del) del.renamedTo = e.path;
        touched.push(e.path, from);
      }
    }
    return touched;
  }

  clear(): void {
    this.entries.clear();
    this.resolved.clear();
    this.hunkCounts.clear();
  }
}
