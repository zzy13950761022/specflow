import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppCore } from '../core/app-core.js';
import { buildDashboard } from './server.js';
import { TemplateError } from '../workspace/template-schema.js';

let home: string; let app: AppCore;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'sf-template-http-')); process.env.SPECFLOW_HOME = home; app = new AppCore(); });
afterEach(async () => { await app.workspace.stop(); delete process.env.SPECFLOW_HOME; await rm(home, { recursive: true, force: true }); });

it('saves and resets a Workspace template with blob checks and rejects malformed or stale requests', async () => {
  const server = await buildDashboard(app, { runnerEnabled: false });
  const path = '/api/workspace/centers/local/templates';
  try {
    const list = await server.inject({ url: path });
    expect(list.statusCode).toBe(200); expect(list.json()).toHaveLength(9);
    const first = list.json()[0];
    const input = { requestId: 'http-save', content: 'HTTP {{title}}', templateDigest: first.templateDigest, expectedBlobs: first.expectedBlobs };
    const saved = await server.inject({ method: 'PUT', url: path + '/spec', payload: input });
    expect(saved.statusCode).toBe(200); expect(saved.json().template.content).toBe(input.content);
    expect(saved.json().publication.status).toBe('applied');
    const stale = await server.inject({ method: 'PUT', url: path + '/spec', payload: { ...input, requestId: 'stale', content: 'Different' } });
    expect(stale.statusCode).toBe(409);
    const latest = saved.json().template;
    const reset = await server.inject({ method: 'POST', url: path + '/spec/reset', payload: { requestId: 'reset', templateDigest: latest.templateDigest, expectedBlobs: latest.expectedBlobs } });
    expect(reset.statusCode).toBe(200); expect(reset.json().template.source).toBe('blueprint-default');
    for (const payload of [{}, { ...input, content: '{{unknown}}' }, { ...input, content: ' ' }]) {
      expect((await server.inject({ method: 'PUT', url: path + '/spec', payload })).statusCode).toBe(400);
    }
    expect((await server.inject({ method: 'PUT', url: path + '/invalid', payload: input })).statusCode).toBe(400);
    expect((await server.inject({ url: '/api/workspace/centers/missing/templates' })).statusCode).toBe(404);
  } finally { await server.close(); }
});

it('returns publication state and frozen request ID on failures, and retries through the dedicated endpoint', async () => {
  const server = await buildDashboard(app, { runnerEnabled: false });
  try {
    const error = new TemplateError('Published; Sync failed', 503, 'pending', { status: 'published', commit: 'a'.repeat(40), requestId: 'pending' });
    vi.spyOn(app.workspace, 'saveTemplate').mockRejectedValue(error);
    vi.spyOn(app.workspace, 'retryTemplate').mockResolvedValue({ requestId: 'pending', publication: { status: 'applied', commit: 'a'.repeat(40) }, template: {} } as any);
    const failed = await server.inject({ method: 'PUT', url: '/api/workspace/centers/local/templates/spec', payload: { requestId: 'pending', content: 'Template', expectedBlobs: { template: null, metadata: null }, templateDigest: 'b'.repeat(64) } });
    expect(failed.statusCode).toBe(503); expect(failed.json()).toMatchObject({ requestId: 'pending', publication: { status: 'published' } });
    const retried = await server.inject({ method: 'POST', url: '/api/workspace/centers/local/templates/spec/retry', payload: { requestId: 'pending' } });
    expect(retried.statusCode).toBe(200); expect(app.workspace.retryTemplate).toHaveBeenCalledWith('local', 'spec', 'pending');
  } finally { await server.close(); }
});

it('exposes spec-level E2E routes and accepts its template without changing shared state', async () => {
  await app.workspace.initialize();
  const spec = await app.workspace.createSpec({ ticketId: 'HTTP-E2E', title: 'Test design' });
  const server = await buildDashboard(app, { runnerEnabled: false });
  const base = '/api/workspace/specs/' + spec.specId + '/e2e';
  try {
    expect((await server.inject({ method: 'POST', url: base })).statusCode).toBe(400);
    const store = (await app.workspace.centers.findSpec(spec.specId)).store;
    const target = { specId: spec.specId, scope: 'shared' as const };
    const shared = (await store.readFlow(target)).workflow;
    shared.stages.forEach(stage => { stage.gate = { status: 'approved' }; stage.aiStatus = 'done'; }); shared.sharedVersion = 'approved-fixture';
    await store.saveWorkflow(target, shared);
    const created = await server.inject({ method: 'POST', url: base });
    expect(created.statusCode).toBe(200); expect(created.json().workflow.stages.map((s: any) => s.id)).toEqual(['e2e_design']);
    expect((await server.inject({ url: base })).json().mapping).toBeNull();
    expect((await server.inject({ url: base + '/handoff' })).json().context).toContain('Scope: e2e');
    const templates = (await server.inject({ url: '/api/workspace/centers/local/templates' })).json();
    const template = templates.find((t: any) => t.stageId === 'e2e_design');
    const save = await server.inject({ method: 'PUT', url: '/api/workspace/centers/local/templates/e2e_design', payload: { requestId: 'e2e-template', content: 'Test design {{title}}', templateDigest: template.templateDigest, expectedBlobs: template.expectedBlobs } });
    expect(save.statusCode).toBe(200);
    expect((await store.readFlow(target)).workflow).toEqual(shared);
  } finally { await server.close(); }
});
