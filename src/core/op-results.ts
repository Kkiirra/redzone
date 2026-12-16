import { ConflictReason, OpResult } from '../types/changed-file';

export const notPending = (path: string): OpResult => ({ ok: false, kind: 'not-found', message: `${path} is not pending review.` });

export const conflict = (reason: ConflictReason, message: string): OpResult => ({ ok: false, kind: 'conflict', reason, message });

export const failure = (error: unknown): OpResult => ({
  ok: false,
  kind: 'error',
  message: error instanceof Error ? error.message : String(error),
});
