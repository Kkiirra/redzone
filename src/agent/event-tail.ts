import * as fs from 'fs';
import { AgentEvent } from '../core/attribution';
import { dataDir, eventsFile } from './hook-script';

/** Follows the hook event log (new lines only) and parses each line. Polls: cheap and reliable. */
export class EventTail {
  private offset = 0;
  private partial = '';
  private running = false;

  constructor(
    private readonly onEvent: (e: AgentEvent) => void,
    private readonly file = eventsFile(),
    private readonly intervalMs = 250,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    try {
      fs.mkdirSync(dataDir(), { recursive: true });
      this.offset = fs.existsSync(this.file) ? fs.statSync(this.file).size : 0; // old history doesn't matter
    } catch {
      this.offset = 0;
    }
    this.partial = '';
    fs.watchFile(this.file, { interval: this.intervalMs, persistent: false }, () => this.poll());
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    fs.unwatchFile(this.file);
  }

  /** Read what was appended since the last poll. Exposed for tests. */
  poll(): void {
    let size: number;
    try {
      size = fs.statSync(this.file).size;
    } catch {
      return;
    }
    if (size < this.offset) this.offset = 0; // truncated / rotated
    if (size === this.offset) return;
    const fd = fs.openSync(this.file, 'r');
    try {
      const buf = Buffer.alloc(size - this.offset);
      fs.readSync(fd, buf, 0, buf.length, this.offset);
      this.offset = size;
      const text = this.partial + buf.toString('utf8');
      const lines = text.split('\n');
      this.partial = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as AgentEvent;
          if (typeof e.t === 'number' && (e.ev === 'pre' || e.ev === 'post' || e.ev === 'end')) this.onEvent(e);
        } catch {
          /* ignore a corrupt line */
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }
}

/**
 * Drop events older than `maxAgeMs`, which can't affect attribution any more. Recent events stay, since
 * other windows sharing the log may still need them. Replaces the file atomically; returns bytes freed.
 */
export function pruneEventLog(maxAgeMs = 60 * 60 * 1000, file = eventsFile(), now = Date.now()): number {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return 0; // no log yet
  }
  if (text.length === 0) return 0;
  const cutoff = now - maxAgeMs;
  const kept = text.split('\n').filter((line) => {
    if (!line.trim()) return false;
    try {
      return (JSON.parse(line) as AgentEvent).t >= cutoff;
    } catch {
      return false; // corrupt line
    }
  });
  const out = kept.length ? kept.join('\n') + '\n' : '';
  if (out.length === text.length) return 0;
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, out);
    fs.renameSync(tmp, file);
  } catch {
    fs.rmSync(tmp, { force: true });
    return 0;
  }
  return Buffer.byteLength(text) - Buffer.byteLength(out);
}
