import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createRefreshQueue } from './refresh-queue';
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test('a burst merges keys into one read without postponing it forever', async () => {
  const batches: string[][] = [];
  const queue = createRefreshQueue<string>(async keys => { batches.push([...keys]); });
  for (let index = 0; index < 20; index++) queue.schedule('spec');
  await vi.advanceTimersByTimeAsync(100); queue.schedule('repositories');
  await vi.advanceTimersByTimeAsync(100);
  expect(batches).toEqual([['spec', 'repositories']]);
  await vi.advanceTimersByTimeAsync(1000); expect(batches).toHaveLength(1);
  queue.dispose();
});

test('events during a slow read produce one trailing read and never overlap', async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const batches: string[][] = [];
  const queue = createRefreshQueue<string>(async keys => { batches.push([...keys]); if (batches.length === 1) await held; });
  const initial = queue.flush('initial'); await vi.advanceTimersByTimeAsync(0);
  for (let index = 0; index < 20; index++) queue.schedule('latest');
  await vi.advanceTimersByTimeAsync(1000); expect(batches).toEqual([['initial']]);
  release(); await initial; await vi.advanceTimersByTimeAsync(200);
  expect(batches).toEqual([['initial'], ['latest']]); queue.dispose();
});

test('continuous events are throttled without starving the last update', async () => {
  const starts: number[] = [];
  const queue = createRefreshQueue<string>(async () => { starts.push(Date.now()); });
  for (let index = 0; index < 20; index++) { queue.schedule('spec'); await vi.advanceTimersByTimeAsync(50); }
  await vi.advanceTimersByTimeAsync(1000);
  expect(starts.length).toBeGreaterThanOrEqual(2);
  expect(starts.length).toBeLessThanOrEqual(3);
  for (let index = 1; index < starts.length; index++) expect(starts[index] - starts[index - 1]).toBeGreaterThanOrEqual(500);
  queue.dispose();
});

test('a manual refresh merges queued events and waits for the requested read', async () => {
  const batches: string[][] = [];
  const queue = createRefreshQueue<string>(async keys => { batches.push([...keys]); });
  queue.schedule('spec'); const done = queue.flush('global');
  await vi.advanceTimersByTimeAsync(0); await done;
  await vi.advanceTimersByTimeAsync(1000);
  expect(batches).toEqual([['spec', 'global']]); queue.dispose();
});

test('dispose cancels scheduled work and aborts an active read', async () => {
  let signal: AbortSignal | undefined; let reads = 0;
  const queue = createRefreshQueue<string>(async (_keys, current) => { signal = current; reads++; await new Promise<void>(resolve => current.addEventListener('abort', () => resolve())); });
  const done = queue.flush('spec'); await vi.advanceTimersByTimeAsync(0);
  queue.schedule('later'); queue.dispose(); await done;
  await vi.advanceTimersByTimeAsync(1000);
  expect(signal?.aborted).toBe(true); expect(reads).toBe(1);
});

test('a failed read does not wedge future refreshes', async () => {
  let reads = 0;
  const queue = createRefreshQueue<string>(async () => { if (++reads === 1) throw new Error('Unavailable'); });
  const first = expect(queue.flush('spec')).rejects.toThrow('Unavailable');
  await vi.advanceTimersByTimeAsync(0); await first;
  const second = queue.flush('spec'); await vi.advanceTimersByTimeAsync(500); await second;
  expect(reads).toBe(2); queue.dispose();
});
