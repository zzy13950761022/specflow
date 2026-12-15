import { useCallback, useEffect, useRef } from 'react';
import { createRefreshQueue } from './refresh-queue';

export function useRefreshQueue<Key>(read: (keys: Set<Key>, signal: AbortSignal) => Promise<void>) {
  const latest = useRef(read); latest.current = read;
  const queue = useRef<ReturnType<typeof createRefreshQueue<Key>>>();
  useEffect(() => {
    const current = createRefreshQueue<Key>((keys, signal) => latest.current(keys, signal));
    queue.current = current;
    return () => { current.dispose(); queue.current = undefined; };
  }, []);
  const schedule = useCallback((key: Key) => queue.current?.schedule(key), []);
  const flush = useCallback((key: Key) => queue.current?.flush(key) ?? Promise.resolve(), []);
  return { schedule, flush };
}
