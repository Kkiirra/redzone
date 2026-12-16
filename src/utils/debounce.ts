export interface Debounced<A extends unknown[]> {
  (...args: A): void;
  cancel(): void;
}

/**
 * Trailing debounce. With `maxWaitMs`, a burst that never pauses (an agent writing files
 * continuously) is still flushed at least every `maxWaitMs`.
 */
export function debounce<A extends unknown[]>(
  fn: (...args: A) => void,
  waitMs: () => number,
  maxWaitMs?: () => number,
): Debounced<A> {
  let timer: NodeJS.Timeout | undefined;
  let lastArgs: A | undefined;
  let firstCallAt: number | undefined;
  const run = () => {
    timer = undefined;
    firstCallAt = undefined;
    const args = lastArgs!;
    lastArgs = undefined;
    fn(...args);
  };
  const d = ((...args: A) => {
    lastArgs = args;
    const now = Date.now();
    firstCallAt ??= now;
    if (timer) clearTimeout(timer);
    let delay = waitMs();
    if (maxWaitMs) delay = Math.max(0, Math.min(delay, firstCallAt + maxWaitMs() - now));
    timer = setTimeout(run, delay);
  }) as Debounced<A>;
  d.cancel = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    lastArgs = undefined;
    firstCallAt = undefined;
  };
  return d;
}
