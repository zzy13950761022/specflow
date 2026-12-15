import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AppCore } from '../core/app-core.js';
import { buildMcpServer } from './server.js';
let home: string; let app: AppCore; let client: Client;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'scoped-mcp-')); process.env.SPECFLOW_HOME = home; app = new AppCore({ runnerEnabled: false }); await app.workspace.initialize(); const server = buildMcpServer(app); const transports = InMemoryTransport.createLinkedPair(); client = new Client({ name: 'scoped-test', version: '1' }); await Promise.all([server.connect(transports[1]), client.connect(transports[0])]); });
afterEach(async () => { await client.close(); await app.workspace.stop(); delete process.env.SPECFLOW_HOME; await rm(home, { recursive: true, force: true }); });
it('scoped MCP exposes reads and bounded outputs but cannot start or approve', async () => {
  const names = (await client.listTools()).tools.map(tool => tool.name);
  expect(names).toContain('list_workspace_specs'); expect(names).toContain('record_workspace_output'); expect(names).toContain('import_legacy_spec');
  expect(names).not.toContain('approve_workspace_stage'); expect(names).not.toContain('start_workspace_stage');
  const spec = await app.workspace.createSpec({ ticketId: 'MCP-1', title: 'Scoped' });
  const result = await client.callTool({ name: 'record_workspace_output', arguments: { specId: spec.specId, scope: 'shared', authority: { runId: 'forged', stageId: 'spec', revision: 0, phase: 'artifact' }, content: '# Unauthorized' } });
  expect(result.isError).toBe(true); expect((await app.workspace.getFlow({ specId: spec.specId, scope: 'shared' })).currentStage.artifact).toBeUndefined();
});


it('accepts E2E scope but rejects repoId and forged E2E output authority', async () => {
  const spec = await app.workspace.createSpec({ ticketId: 'MCP-E2E', title: 'Scoped E2E' });
  const store = (await app.workspace.centers.findSpec(spec.specId)).store;
  const target = { specId: spec.specId, scope: 'shared' as const };
  const shared = (await store.readFlow(target)).workflow;
  shared.stages.forEach(stage => { stage.gate = { status: 'approved' }; stage.aiStatus = 'done'; }); shared.sharedVersion = 'approved-fixture';
  await store.saveWorkflow(target, shared); await app.workspace.ensureE2e(spec.specId);
  const read = await client.callTool({ name: 'get_workspace_flow', arguments: { specId: spec.specId, scope: 'e2e' } });
  expect(read.isError).not.toBe(true); expect(JSON.stringify(read.content)).toContain('e2e_design');
  const invalid = await client.callTool({ name: 'get_workspace_flow', arguments: { specId: spec.specId, scope: 'e2e', repoId: 'wrong' } });
  expect(invalid.isError).toBe(true);
  const result = await client.callTool({ name: 'record_workspace_output', arguments: { specId: spec.specId, scope: 'e2e', authority: { runId: 'forged', stageId: 'e2e_design', revision: 0, phase: 'artifact' }, content: '# Unauthorized' } });
  expect(result.isError).toBe(true);
  expect((await app.workspace.getFlow({ specId: spec.specId, scope: 'e2e' })).currentStage.artifact).toBeUndefined();
});
