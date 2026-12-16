const SLOW_RUN_MS = 100;
const SLOW_WAIT_MS = 200;

/** Runs async jobs one at a time per key (a file path), so observing and accepting never interleave. */
export class PathLock {
  private readonly tails = new Map<string, Promise<unknown>>();

  /** `onSlow` hears about jobs that ran, or waited, unusually long. */
  constructor(private readonly onSlow?: (key: string, ranMs: number, waitedMs: number) => void) {}

  run<T>(key: string, job: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const queuedAt = Date.now();
    const result = previous
      .catch(() => undefined) // a failed earlier job mustn't block this one
      .then(async () => {
        const startedAt = Date.now();
        try {
          return await job();
        } finally {
          const ranMs = Date.now() - startedAt;
          const waitedMs = startedAt - queuedAt;
          if (ranMs > SLOW_RUN_MS || waitedMs > SLOW_WAIT_MS) this.onSlow?.(key, ranMs, waitedMs);
        }
      });
    const tail = result.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }
}
