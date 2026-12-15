import { expect, it, vi } from 'vitest';
import { retryTransient } from './document-retry.js';
it('retries one transient transport error within the original signal budget', async () => {
  const signal = AbortSignal.timeout(3000), work = vi.fn().mockRejectedValueOnce(Object.assign(new Error('reset'), { code: 'ECONNRESET' })).mockResolvedValue('ready');
  await expect(retryTransient(work, signal, 'Document read')).resolves.toBe('ready'); expect(work).toHaveBeenCalledTimes(2);
});
it.each(['CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'])('does not retry certificate failures (%s)', async code => {
  const work = vi.fn().mockRejectedValue(Object.assign(new Error('certificate'), { code }));
  await expect(retryTransient(work, AbortSignal.timeout(1000), 'Document read')).rejects.toThrow(/connection failed/i);
  expect(work).toHaveBeenCalledOnce();
});
it('does not retry a caller cancellation', async () => {
  const controller = new AbortController(), work = vi.fn(async () => { controller.abort(); throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }); });
  await expect(retryTransient(work, controller.signal, 'Document read')).rejects.toThrow(); expect(work).toHaveBeenCalledOnce();
});
