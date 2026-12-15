export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error('Document preparation interrupted'));
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
  });
}
const transientCodes = new Set(['ECONNRESET','ECONNREFUSED','ETIMEDOUT','EAI_AGAIN','ENOTFOUND','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET']);
const certificateCodes = new Set(['CERT_HAS_EXPIRED','ERR_TLS_CERT_ALTNAME_INVALID','UNABLE_TO_VERIFY_LEAF_SIGNATURE','DEPTH_ZERO_SELF_SIGNED_CERT']);
function transportCode(error: unknown): string | undefined {
  const codes: string[] = []; let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const item = current as { code?: unknown; cause?: unknown; errors?: Array<{code?: unknown}> };
    if (typeof item.code === 'string') codes.push(item.code);
    if (Array.isArray(item.errors)) for (const nested of item.errors.slice(0,10)) if (typeof nested?.code === 'string') codes.push(nested.code);
    current = item.cause;
  }
  return codes.find(code => certificateCodes.has(code)) ?? codes.find(code => transientCodes.has(code));
}
/** Retry one transient provider-transport failure within the caller's original deadline. */
export async function retryTransient<T>(work: () => Promise<T>, signal: AbortSignal, label: string): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    try { return await abortable(work(), signal); }
    catch (error) {
      signal.throwIfAborted(); const code = transportCode(error);
      if (attempt === 0 && code && transientCodes.has(code)) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try { await abortable(new Promise<void>(resolve => { timer = setTimeout(resolve,250); }), signal); }
        finally { if (timer) clearTimeout(timer); }
        continue;
      }
      if (code) throw new Error(label + ' connection failed (' + code + '). Retry when the provider is available.', { cause: error });
      if (error instanceof TypeError && ['fetch failed','terminated'].includes(error.message)) {
        throw new Error(label + ' connection failed. Retry when the provider is available.', { cause: error });
      }
      throw error;
    }
  }
  throw new Error(label + ' connection failed.');
}
