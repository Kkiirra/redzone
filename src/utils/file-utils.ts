import * as fs from 'fs';
import * as path from 'path';
import { sha1 } from './hash';

export type SkipReason =
  | 'excluded'
  | 'too-large'
  | 'binary'
  | 'encoding'
  | 'symlink'
  | 'not-a-file'
  | 'unreadable'
  | 'unstable';

export type ReadResult =
  | { kind: 'ok'; content: string; hash: string; size: number; mtimeMs: number; ctimeMs: number; readAt: number }
  | { kind: 'missing' }
  | { kind: 'skip'; reason: SkipReason; detail?: string };

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Safely read an eligible text file:
 *  - symlinks / non-files / oversize / binary / non-UTF-8 files are reported, never thrown;
 *  - the file is stat'ed before and after reading and retried if it changed mid-read.
 */
export async function readTextFile(abs: string, maxSize: number): Promise<ReadResult> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const readAt = Date.now();
    let before: fs.Stats;
    try {
      before = await fs.promises.lstat(abs);
    } catch (e) {
      return errResult(e);
    }
    if (before.isSymbolicLink()) return { kind: 'skip', reason: 'symlink' };
    if (!before.isFile()) return { kind: 'skip', reason: 'not-a-file' };
    if (before.size > maxSize) return { kind: 'skip', reason: 'too-large', detail: `${before.size} bytes` };

    let buf: Buffer;
    try {
      buf = await fs.promises.readFile(abs);
    } catch (e) {
      return errResult(e);
    }
    let after: fs.Stats;
    try {
      after = await fs.promises.lstat(abs);
    } catch (e) {
      return errResult(e);
    }
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || buf.length !== before.size) {
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
      continue;
    }
    if (buf.length > maxSize) return { kind: 'skip', reason: 'too-large', detail: `${buf.length} bytes` };
    if (buf.subarray(0, 8000).includes(0)) return { kind: 'skip', reason: 'binary' };
    let content: string;
    try {
      content = decoder.decode(buf);
    } catch {
      return { kind: 'skip', reason: 'encoding', detail: 'not valid UTF-8' };
    }
    return { kind: 'ok', content, hash: sha1(buf), size: buf.length, mtimeMs: after.mtimeMs, ctimeMs: after.ctimeMs, readAt };
  }
  return { kind: 'skip', reason: 'unstable', detail: 'file kept changing while being read' };
}

function errResult(e: unknown): ReadResult {
  const code = (e as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
  return { kind: 'skip', reason: 'unreadable', detail: code ?? String(e) };
}

/** Hash of the text exactly as it would be written (UTF-8). */
export function hashText(text: string): string {
  return sha1(Buffer.from(text, 'utf8'));
}

export async function writeTextFile(abs: string, content: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(abs), { recursive: true });
  await fs.promises.writeFile(abs, content, 'utf8');
}

export async function removeFile(abs: string): Promise<void> {
  try {
    await fs.promises.unlink(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

export async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i]);
    }
  });
  await Promise.all(workers);
}
