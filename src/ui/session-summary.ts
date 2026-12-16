import { formatTime } from '../utils/time';

interface SnapshotInfo {
  startedAt?: number;
  filesSnapshotted: number;
  filesSkipped: number;
}

/** "Started 14:32:05. 340 files snapshotted, 3 skipped (binary / too large / unreadable)." */
export function describeSession(info: SnapshotInfo): string {
  const started = info.startedAt ? `Started ${formatTime(info.startedAt)}. ` : '';
  return `${started}${info.filesSnapshotted} files snapshotted, ${info.filesSkipped} skipped (binary / too large / unreadable).`;
}
