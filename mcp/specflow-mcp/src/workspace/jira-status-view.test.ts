import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceConfig } from './config.js';
import { SpecCenterService } from './centers.js';
import { WorkspaceJiraStatus } from './jira-status-view.js';
import { JiraWritebackError } from '../integrations/jira.js';
let home: string; let specId: string; let status: WorkspaceJiraStatus; let centers: SpecCenterService;
let calls: number; let current: string; let failure: JiraWritebackError | undefined; let identity: { profileId: string; instanceId: string; connectionId: string };
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'jira-status-view-')); centers = new SpecCenterService(new WorkspaceConfig(home)); const store = await centers.initializeLocal();
  specId = (await store.createSpec({ ticketId: 'TEST-1', title: 'Feature' })).specId;
  calls = 0; current = 'In Progress'; failure = undefined; identity = { profileId: 'local', instanceId: 'https://jira.example.test', connectionId: 'a' };
  status = new WorkspaceJiraStatus(centers, { writebackIdentity: async () => identity, issueStatus: async () => { calls++; if (failure) throw failure; return { name: current }; } });
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });
it('displays real Jira state for a Jira-based local Spec and coalesces identical reads', async () => {
  const states = await Promise.all([status.state(specId), status.state(specId)]);
  expect(states[0]).toMatchObject({ issueKey: 'TEST-1', issueUrl: 'https://jira.example.test/browse/TEST-1', status: { name: 'In Progress' } }); expect(calls).toBe(1);
  current = 'Done'; expect((await status.state(specId)).status?.name).toBe('In Progress'); expect(calls).toBe(1);
  expect((await status.state(specId, true)).status?.name).toBe('Done'); expect(calls).toBe(2);
});
it('invalidates a read after writeback and never reuses another configured Jira connection', async () => {
  await status.state(specId); current = 'Resolved'; status.invalidate(); expect((await status.state(specId)).status?.name).toBe('Resolved');
  identity = { ...identity, instanceId: 'https://other.example', connectionId: 'b' }; current = 'Custom QA';
  expect(await status.state(specId)).toMatchObject({ issueUrl: 'https://other.example/browse/TEST-1', status: { name: 'Custom QA' } }); expect(calls).toBe(3);
});
it('does not present an older successful value as current when refresh fails', async () => {
  await status.state(specId); failure = new JiraWritebackError('auth_required', 'Check the configured Jira MCP credentials.');
  expect(await status.state(specId, true)).toMatchObject({ status: null, failure: 'auth_required', profileId: 'local' });
  failure = undefined; current = 'Done'; expect((await status.state(specId, true)).status?.name).toBe('Done');
});
it('does not call Jira for a non-Jira Spec identifier', async () => {
  const store = await centers.initializeLocal(); const metadata = await store.createSpec({ ticketId: 'LOCAL', title: 'Local note' });
  expect(await status.state(metadata.specId)).toMatchObject({ issueKey: null, status: null }); expect(calls).toBe(0);
});
it('refreshes a cached remote status after the polling freshness interval', async () => {
  await status.state(specId); current = 'Done'; const now = Date.now(); const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 30_000);
  try { expect((await status.state(specId)).status?.name).toBe('Done'); expect(calls).toBe(2); }
  finally { clock.mockRestore(); }
});
