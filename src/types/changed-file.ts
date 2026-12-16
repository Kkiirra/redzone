import { DiffStatus, FileDiff } from '../diff/diff-types';

/** A file with unresolved differences between its baseline and its current state. */
export interface ChangedFile {
  /** Workspace-relative POSIX path. */
  path: string;
  status: DiffStatus;
  additions: number;
  deletions: number;
  diff: FileDiff;
  /** Hash of the content last inspected; undefined when the file was deleted. */
  currentHash: string | undefined;
  /** Baseline version this diff was computed against. */
  baselineVersion: number;
  renamedFrom?: string;
  renamedTo?: string;
  /** The agent session that wrote the change (the hook's session_id), when known. */
  sessionId?: string;
  updatedAt: number;
}

/** A file as it was left when its review was completed. */
export interface FileVersion {
  decision: 'accepted' | 'rejected';
  at: number;
  /** Where the text is kept (see SnapshotManager.saveVersion). Missing when it could not be kept. */
  key?: string;
  /** The review left no file behind (a deletion was kept, or a new file undone): the text is what the file was. */
  gone?: boolean;
}

/** A file whose review has been completed during this session. */
export interface ResolvedFile {
  path: string;
  status: DiffStatus;
  decision: 'accepted' | 'rejected';
  additions: number;
  deletions: number;
  resolvedAt: number;
  /** Every time its review was completed, newest first; at most `MAX_VERSIONS`. */
  versions: FileVersion[];
}

export type OpResult =
  | { ok: true }
  | { ok: false; kind: 'not-found'; message: string }
  | { ok: false; kind: 'conflict'; reason: ConflictReason; message: string }
  | { ok: false; kind: 'error'; message: string };

export type ConflictReason =
  | 'changed-since-inspected'
  | 'unsaved-editor'
  | 'hunk-not-found'
  | 'patch-ambiguous'
  | 'patch-not-found';
