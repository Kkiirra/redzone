import * as fs from 'fs';
import * as path from 'path';

/*
 * Snapshot files spill into one directory per review session, inside a folder that every VS Code window
 * shares. A window must therefore only ever delete what no live window can still be using.
 */

/** Name of the spill directory of a session started at `now` by the extension host process `pid`. */
export function sessionDirName(now: number, pid: number): string {
  return `session-${now.toString(36)}-${pid}`;
}

/** Older versions named it `session-<time>` only; such a directory cannot be tied to a process. */
const NAME = /^session-([0-9a-z]+)(?:-(\d+))?$/;
const LEGACY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'; // exists, but is not ours to signal
  }
}

/**
 * Remove the spill directories that a crashed window left behind: those whose owning process is gone,
 * and (old versions, no owner recorded) those more than a day old. Never touches another live window's.
 */
export async function removeStaleSessions(
  spillDir: string,
  now = Date.now(),
  isAlive: (pid: number) => boolean = processIsAlive,
): Promise<void> {
  let names: string[];
  try {
    names = await fs.promises.readdir(spillDir);
  } catch {
    return; // nothing was ever spilled
  }
  for (const name of names) {
    const m = NAME.exec(name);
    if (!m) continue;
    const stale = m[2] !== undefined ? !isAlive(Number(m[2])) : now - parseInt(m[1], 36) > LEGACY_MAX_AGE_MS;
    if (stale) await fs.promises.rm(path.join(spillDir, name), { recursive: true, force: true }).catch(() => undefined);
  }
}
