import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AppCore } from '../core/app-core.js';
import { buildDashboard } from './server.js';
import { pickFolder } from './folder-picker.js';
vi.mock('./folder-picker.js', () => ({ pickFolder: vi.fn() }));
let home: string; let app: AppCore;
beforeEach(async () => { vi.mocked(pickFolder).mockReset(); home = await mkdtemp(join(tmpdir(), 'workspace-http-')); process.env.SPECFLOW_HOME = home; app = new AppCore(); });
afterEach(async () => { await app.workspace.stop(); delete process.env.SPECFLOW_HOME; await rm(home, { recursive: true, force: true }); });
it('returns a structured Jira duplicate conflict and does not create or start another Spec', async () => {
  const server = await buildDashboard(app, { runnerEnabled: false });
  try {
    const original = await server.inject({ method: 'POST', url: '/api/workspace/specs', payload: { ticketId: 'TASK-73558', title: 'Existing scope' } });
    expect(original.statusCode).toBe(200);
    const specId = original.json().specId;
    const duplicate = await server.inject({ method: 'POST', url: '/api/workspace/specs', payload: { ticketId: ' task-73558 ', title: 'Duplicate scope' } });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toMatchObject({ code: 'JIRA_SPEC_ALREADY_EXISTS', ticketId: 'TASK-73558', existingSpecs: [{ specId, remoteId: 'local', title: 'Existing scope' }] });
    expect(await app.workspace.listSpecs()).toHaveLength(1);
  } finally { await server.close(); }
});

it('provides read-only Jira uniqueness lookup and validates its query', async () => {
  const server = await buildDashboard(app, { runnerEnabled: false });
  try {
    const existing = await app.workspace.createSpec({ ticketId: 'TASK-73558', title: 'Existing scope' });
    const result = await server.inject({ url: '/api/workspace/jira-specs?ticketId=task-73558' });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ ticketId: 'TASK-73558', existingSpecs: [{ specId: existing.specId, remoteId: 'local', title: 'Existing scope' }] });
    const nonJira = await server.inject({ url: '/api/workspace/jira-specs?ticketId=planning-note' });
    expect(nonJira.json()).toEqual({ ticketId: null, existingSpecs: [] });
    expect((await server.inject({ url: '/api/workspace/jira-specs' })).statusCode).toBe(400);
    expect((await server.inject({ url: '/api/workspace/jira-specs?ticketId=TASK-73558&force=true' })).statusCode).toBe(400);
    expect(await app.workspace.listSpecs()).toHaveLength(1);
  } finally { await server.close(); }
});
it('provides a read-only Jira status endpoint without accepting ticket overrides or mutations', async () => {
  const server = await buildDashboard(app);
  try {
    const metadata = await app.workspace.createSpec({ ticketId: 'JIRA-1', title: 'Status' }); const base = '/api/workspace/specs/' + metadata.specId + '/jira-status';
    const state = await server.inject({ url: base }); expect(state.statusCode).toBe(200); expect(state.json()).toMatchObject({ issueKey: 'JIRA-1', status: null });
    expect((await server.inject({ url: base + '?ticketId=OTHER-1' })).statusCode).toBe(400);
    expect((await server.inject({ method: 'POST', url: base, payload: { status: 'Done' } })).statusCode).toBe(404);
  } finally { await server.close(); }
});
it('exposes only parent milestone actions and rejects missing human acceptance or arbitrary status payloads', async () => {
  const server = await buildDashboard(app);
  try {
    const metadata = await app.workspace.createSpec({ ticketId: 'JIRA-1', title: 'Milestones' });
    const base = '/api/workspace/specs/' + metadata.specId + '/jira-milestones';
    const state = await server.inject({ url: base }); expect(state.statusCode).toBe(200); expect(state.json()).toMatchObject({ binding: null, acceptance: null, jobs: [] });
    const accepted = await server.inject({ method: 'POST', url: base + '/accept', payload: { expectedDigest: state.json().digest, requestId: 'accept', deliveries: [] } }); expect(accepted.statusCode).toBe(400);
    const unsafe = await server.inject({ method: 'PUT', url: base + '/mapping', payload: { enabled: false, transitionId: '81' } }); expect(unsafe.statusCode).toBe(400);
    const invalid = await server.inject({ method: 'POST', url: base + '/retry', payload: { jobId: '../outside' } }); expect(invalid.statusCode).toBe(400);
  } finally { await server.close(); }
});
it('exposes Jira comment state and rejects arbitrary tools or unsafe retry IDs', async () => {
  const server = await buildDashboard(app);
  try {
    const metadata = await app.workspace.createSpec({ ticketId: 'JIRA-1', title: 'Jira binding' });
    const base = '/api/workspace/specs/' + metadata.specId + '/shared/jira-comments';
    const state = await server.inject({ url: base }); expect(state.statusCode).toBe(200); expect(state.json()).toMatchObject({ binding: null, jobs: [] });
    const malicious = await server.inject({ method: 'PUT', url: base, payload: { enabled: false, command: 'arbitrary' } }); expect(malicious.statusCode).toBe(404);
    const invalid = await server.inject({ method: 'POST', url: base + '/retry', payload: { jobId: '../outside' } }); expect(invalid.statusCode).toBe(400);
    const local = await server.inject({ method: 'PUT', url: base, payload: { enabled: true, issueKey: 'JIRA-1', documentBaseUrl: 'https://github.com/team/specs' } });
    expect(local.statusCode).toBe(404);
  } finally { await server.close(); }
});
it('preserves the reviewed Jira binding version on artifact and report approval requests', async () => {
  const server = await buildDashboard(app);
  const approved = vi.spyOn(app.workspace, 'approve').mockResolvedValue({} as never);
  const reviewed = vi.spyOn(app.workspace, 'reviewReports').mockResolvedValue({} as never);
  try {
    const token = 'reviewed-binding';
    const response = await server.inject({ method: 'POST', url: '/api/workspace/specs/TEST-1/shared/approve', payload: { stageId: 'spec', expectedRevision: 0, expectedPhase: 'artifact', expectedDigest: 'a'.repeat(64), jiraBindingVersion: token } });
    expect(response.statusCode).toBe(200); expect(approved.mock.calls[0][1].jiraBindingVersion).toBe(token);
    const reports = await server.inject({ method: 'POST', url: '/api/workspace/specs/TEST-1/dev/repo/reports/review-all', payload: { expectedRevision: 0, verdict: 'approved', jiraBindingVersion: token, reviews: [{ subtaskId: 'task-1', expectedReviewId: 'review-1', codeFingerprint: 'source', expectedDigest: 'a'.repeat(64) }] } });
    expect(reports.statusCode).toBe(200); expect(reviewed.mock.calls[0][2].jiraBindingVersion).toBe(token);
  } finally { approved.mockRestore(); reviewed.mockRestore(); await server.close(); }
});
it('accepts a spec-only batch Refresh with no remote Workspaces', async () => {
  const server = await buildDashboard(app);
  try {
    const response = await server.inject({ method: 'POST', url: '/api/workspace/centers/sync-specs' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ results: [] });
  } finally { await server.close(); }
});
it('routes scoped spec synchronization to the selected Workspace without changing full Sync', async () => {
  const scoped = vi.spyOn(app.workspace.centers, 'syncUnlocked').mockResolvedValue({ status: 'synced', commit: 'head', conflicts: [], missing: [] });
  const full = vi.spyOn(app.workspace.centers, 'sync').mockResolvedValue({ status: 'synced', commit: 'head', conflicts: [], missing: [] });
  const server = await buildDashboard(app);
  try {
    const response = await server.inject({ method: 'POST', url: '/api/workspace/centers/current/sync-specs' });
    expect(response.statusCode).toBe(200);
    expect(response.json().status).toBe('synced');
    expect(scoped).toHaveBeenCalledWith('current', { syncCodingRepositories: false });
    expect(full).not.toHaveBeenCalled();
    expect((await server.inject({ method: 'POST', url: '/api/workspace/centers/current/sync' })).statusCode).toBe(200);
    expect(full).toHaveBeenCalledWith('current');
  } finally { scoped.mockRestore(); full.mockRestore(); await server.close(); }
});
it('accepts scoped mutations without a session and exposes idle shared flows', async () => {
  const server = await buildDashboard(app, { runnerEnabled: false });
  try {
    const created = await server.inject({ method: 'POST', url: '/api/workspace/specs', headers: { origin: 'https://dashboard.example' }, payload: { ticketId: 'HTTP-1', title: 'Scoped HTTP' } });
    expect(created.statusCode).toBe(200);
    const specId = created.json().specId;
    const flow = await server.inject({ url: '/api/workspace/specs/' + specId + '/shared' });
    expect(flow.json().workflow.stages.map((stage: { id: string }) => stage.id)).toEqual(['spec', 'requirements']);
    expect(flow.json().runnerAvailable).toBe(false);
    const start = await server.inject({ method: 'POST', url: '/api/workspace/specs/' + specId + '/shared/start', payload: { stageId: 'spec', expectedRevision: 0, expectedPhase: 'artifact', requestId: 'first-start' } });
    expect(start.statusCode).toBe(400);
    expect(start.json().error).toContain('Choose an Agent profile');
    for (const operation of ['start', 'approve', 'revise', 'reject', 'pause']) {
      const response = await server.inject({ method: 'POST', url: '/api/workspace/specs/' + specId + '/shared/' + operation, payload: { stageId: 'spec', expectedRevision: 0 } });
      expect(response.statusCode).toBe(400); expect(response.json().error).toContain('expectedPhase');
    }
    const missingReceipt = await server.inject({ method: 'POST', url: '/api/workspace/specs/' + specId + '/shared/start', payload: { stageId: 'spec', expectedRevision: 0, expectedPhase: 'artifact' } });
    expect(missingReceipt.json().error).toContain('requestId');
    const missingDigest = await server.inject({ method: 'POST', url: '/api/workspace/specs/' + specId + '/shared/approve', payload: { stageId: 'spec', expectedRevision: 0, expectedPhase: 'artifact' } });
    expect(missingDigest.json().error).toContain('expectedDigest');

    expect((await server.inject({ method: 'PATCH', url: '/api/workspace/centers/nope', payload: { showSpecs: false } })).statusCode).toBe(400);
    expect(server.hasRoute({ method: 'GET', url: '/api/review-session' })).toBe(false);
  } finally { await server.close(); }
});

it('deletes workspace configuration without a session and reports the retained cache', async () => {
  await app.workspace.config.addCenter({ name: 'Delete me', url: 'https://example.com/delete.git', branch: 'main', remoteId: 'delete-me' });
  const checkout = app.workspace.config.centerCheckout('delete-me');
  await mkdir(checkout, { recursive: true });
  const server = await buildDashboard(app, { runnerEnabled: false });
  try {
    const removed = await server.inject({ method: 'DELETE', url: '/api/workspace/centers/delete-me' });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().center.remoteId).toBe('delete-me');
    expect(removed.json().retainedCachePaths).toEqual([checkout]);
    expect((await app.workspace.listCenters())).toEqual([]);
    expect(await stat(checkout)).toBeTruthy();
  } finally { await server.close(); }
});

it('returns the selected native directory without registering or mapping a repository', async () => {
  vi.mocked(pickFolder).mockResolvedValue('/Users/me/projects/checkout');
  const server = await buildDashboard(app);
  try {
    const response = await server.inject({ method: 'POST', url: '/api/workspace/directories/pick' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ path: '/Users/me/projects/checkout' });
    expect(pickFolder).toHaveBeenCalledOnce();
    expect(await app.listRepos()).toEqual([]);
    expect((await app.workspace.config.mappings()).developmentPaths).toEqual({});
  } finally { await server.close(); }
});

it('returns a cancelled native directory selection without an error', async () => {
  vi.mocked(pickFolder).mockResolvedValue(null);
  const server = await buildDashboard(app);
  try {
    const response = await server.inject({ method: 'POST', url: '/api/workspace/directories/pick' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ path: null });
  } finally { await server.close(); }
});

it('reports native directory picker errors', async () => {
  vi.mocked(pickFolder).mockRejectedValue(new Error('Directory chooser unavailable'));
  const server = await buildDashboard(app);
  try {
    const response = await server.inject({ method: 'POST', url: '/api/workspace/directories/pick' });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'Directory chooser unavailable' });
  } finally { await server.close(); }
});
