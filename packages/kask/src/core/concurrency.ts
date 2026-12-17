import { throwIfAborted } from "./errors";

export async function mapWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  concurrency: number,
  fn: (item: T, index: number, signal: AbortSignal) => Promise<R>,
  signal?: AbortSignal,
) {
  throwIfAborted(signal);

  if (items.length === 0) return [] as R[];

  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  const results = Array.from<R>({ length: items.length });
  const workerAbort = new AbortController();

  const effectiveSignal = signal
    ? AbortSignal.any([workerAbort.signal, signal])
    : workerAbort.signal;

  let next = 0;
  let firstError: unknown;
  let failed = false;

  async function worker() {
    while (!failed && !effectiveSignal.aborted && next < items.length) {
      const idx = next;

      next += 1;

      try {
        results[idx] = await fn(items[idx] as T, idx, effectiveSignal);
      } catch (err) {
        if (!failed) {
          failed = true;

          firstError = err;

          workerAbort.abort(err);
        }

        return;
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, worker));

  if (failed) throw firstError;

  throwIfAborted(signal);

  return results;
}
