import { SessionInfo, SessionStatus } from '../types/review-session';

/** Tracks the session's status and timing, and hands out a cancellation signal. */
export class SessionManager {
  private status: SessionStatus = 'inactive';
  private root?: string;
  private startedAt?: number;
  private abort?: AbortController;
  filesSnapshotted = 0;
  filesSkipped = 0;

  begin(root: string): AbortSignal {
    if (this.status !== 'inactive') throw new Error('A review session is already running.');
    this.status = 'starting';
    this.root = root;
    this.abort = new AbortController();
    this.filesSnapshotted = 0;
    this.filesSkipped = 0;
    return this.abort.signal;
  }

  activate(): void {
    this.status = 'active';
    this.startedAt = Date.now();
  }

  end(): void {
    this.abort?.abort();
    this.abort = undefined;
    this.status = 'inactive';
    this.root = undefined;
    this.startedAt = undefined;
  }

  get isActive(): boolean {
    return this.status === 'active';
  }
  get isStarting(): boolean {
    return this.status === 'starting';
  }
  get isInactive(): boolean {
    return this.status === 'inactive';
  }
  get workspaceRoot(): string | undefined {
    return this.root;
  }
  get signal(): AbortSignal | undefined {
    return this.abort?.signal;
  }

  info(): SessionInfo {
    return {
      status: this.status,
      root: this.root,
      startedAt: this.startedAt,
      filesSnapshotted: this.filesSnapshotted,
      filesSkipped: this.filesSkipped,
    };
  }
}
