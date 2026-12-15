import { afterEach, expect, test, vi } from 'vitest';
import { api, connectWs } from './api';
import { workspaceApi } from './workspace-api';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

test('both API clients send operations directly without session acquisition or token headers', async () => {
  const requests: Array<{ url: string; method: string; token: string | null; body?: string }> = [];
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    requests.push({ url, method: options?.method ?? 'GET', token: new Headers(options?.headers).get('x-specflow-review-session'), body: options?.body as string | undefined });
    return Response.json({});
  });
  await api.agentSettings();
  await api.detectAgent({ agent: 'codex' });
  await workspaceApi.visibility('team', false);
  expect(requests).toEqual([
    { url: '/api/agents/settings', method: 'GET', token: null, body: undefined },
    { url: '/api/agents/detect', method: 'POST', token: null, body: '{"agent":"codex"}' },
    { url: '/api/workspace/centers/team', method: 'PATCH', token: null, body: '{"showSpecs":false}' },
  ]);
});

test('syncs only the selected Workspace specs through the scoped endpoint', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ status: 'synced' }));
  vi.stubGlobal('fetch', fetch);
  await workspaceApi.syncWorkspaceSpecs('team/current');
  expect(fetch).toHaveBeenCalledWith('/api/workspace/centers/team%2Fcurrent/sync-specs', expect.objectContaining({ method: 'POST' }));
});


test('live progress can recover after every socket opens without triggering a global first-load refresh', () => {
  vi.useFakeTimers();
  const sockets: any[] = [];
  class Socket {
    onopen?: () => void;
    onclose?: () => void;
    close() { this.onclose?.(); }
    constructor() { sockets.push(this); }
  }
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('location', { protocol: 'http:', host: 'localhost' });
  const recovered = vi.fn(), reconnected = vi.fn();
  const stop = connectWs(() => {}, reconnected, recovered);
  expect(recovered).not.toHaveBeenCalled();
  sockets[0].onopen();
  expect(recovered).toHaveBeenCalledTimes(1);
  expect(reconnected).not.toHaveBeenCalled();
  sockets[0].close(); vi.advanceTimersByTime(1000); sockets[1].onopen();
  expect(recovered).toHaveBeenCalledTimes(2);
  expect(reconnected).toHaveBeenCalledTimes(1);
  stop(); vi.advanceTimersByTime(30000);
  expect(sockets).toHaveLength(2);
});
