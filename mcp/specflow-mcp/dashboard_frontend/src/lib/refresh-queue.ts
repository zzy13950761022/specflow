/** Merge event bursts, bound refresh frequency, and serialize reads. */
export function createRefreshQueue<Key>(read: (keys: Set<Key>, signal: AbortSignal) => Promise<void>, delay = 200, interval = 500) {
  let pending = new Set<Key>();
  type Waiter = { resolve(): void; reject(error: unknown): void };
  let waiters: Waiter[] = [];
  let activeWaiters: Waiter[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let stopped = false;
  let lastStart = -Infinity;
  let controller: AbortController | undefined;

  function arm(immediate = false) {
    if (stopped || running || !pending.size) return;
    if (timer !== undefined) {
      if (!immediate) return;
      clearTimeout(timer);
    }
    timer = setTimeout(run, Math.max(immediate ? 0 : delay, interval - (Date.now() - lastStart)));
  }
  async function run() {
    timer = undefined;
    if (stopped || running || !pending.size) return;
    const keys = pending; pending = new Set();
    const batch = waiters; waiters = []; activeWaiters = batch;
    running = true; lastStart = Date.now();
    const current = new AbortController(); controller = current;
    try { await read(keys, current.signal); batch.forEach(waiter => waiter.resolve()); }
    catch (error) { batch.forEach(waiter => stopped ? waiter.resolve() : waiter.reject(error)); }
    finally { running = false; controller = undefined; activeWaiters = []; arm(); }
  }
  return {
    schedule(key: Key) { if (!stopped) { pending.add(key); arm(); } },
    flush(key: Key): Promise<void> {
      if (stopped) return Promise.resolve();
      pending.add(key);
      const promise = new Promise<void>((resolve, reject) => waiters.push({ resolve, reject }));
      arm(true);
      return promise;
    },
    dispose() {
      stopped = true;
      clearTimeout(timer); timer = undefined;
      controller?.abort(); pending.clear();
      [...waiters, ...activeWaiters].forEach(waiter => waiter.resolve()); waiters = [];
    },
  };
}
