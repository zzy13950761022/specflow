import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkspaceApplication, type WorkspaceTurn } from './application.js';
import { WorkspaceConfig } from './config.js';
import { AgentSettingsStore } from '../automation/agent-settings.js';
import { BusinessContextService } from '../business-context/service.js';
import { parseReferences } from '../business-context/references.js';
import { parseDocumentSource } from '../business-context/source.js';
import type { FlowTarget } from './models.js';

let home: string, app: WorkspaceApplication, target: FlowTarget;
const turns: WorkspaceTurn[] = [];
const source = parseDocumentSource('Official Extension Guide',
  'https://docs.example.test/guides/extension-contract',
  'workspace-doc', ['https://docs.example.test']) as ReturnType<typeof parseDocumentSource> & { documentId: string };
const markdown = '# Extension\n\nWORKSPACE_DYNAMIC_CONTEXT';
const search = vi.fn(async () => [{ source, queryIndex: 0, rank: 1 }]);
const fetchDocument = vi.fn(async () => [{ source, markdown, contentHash: createHash('sha256').update(markdown).digest('hex'),
  contentLength: markdown.length, verifiedAt: '2026-12-01T01:00:00.000Z' }]);
const createRun = vi.fn(() => ({ search, fetch: fetchDocument }));
const selector = {
  selectConcepts: vi.fn(async () => ({ sessionId: 'workspace', selection: { concepts: [{ text: 'extension contract', reason: 'Relevant' }], noMaterialReason: null } })),
  selectDynamicDocuments: vi.fn(async () => ({ sessionId: 'workspace', selection: { documents: [{ documentId: source.documentId, reason: 'Relevant', focus: [] }], noMaterialReason: null } })),
  selectDynamicFragments: vi.fn(async (_input: unknown, index: any[], links: any[]) => ({ sessionId: 'workspace', selection: {
    fragments: index.map(item => ({ sourceId: item.source.source.sourceId, fragmentId: item.fragments.at(-1).fragmentId, reason: 'Relevant' })),
    links: links.map(item => ({ sourceId: item.source.sourceId, reason: 'Approved' })), noMaterialReason: null,
  } })),
};

beforeEach(async () => {
  vi.stubEnv('SPECFLOW_DOCUMENTS_MCP_SERVER', 'test-docs');
  vi.stubEnv('SPECFLOW_DOCUMENTS_ALLOWED_ORIGINS', 'https://docs.example.test');
  home = await mkdtemp(join(tmpdir(), 'workspace-context-v3-')); const config = new WorkspaceConfig(home); const settings = new AgentSettingsStore(home);
  await settings.save({ revision: 0, defaultProfileId: 'fixture', profiles: [{ id: 'fixture', name: 'Fixture', agent: 'codex', command: process.execPath }] });
  turns.length = 0; search.mockClear(); fetchDocument.mockClear(); createRun.mockClear(); selector.selectConcepts.mockClear(); selector.selectDynamicDocuments.mockClear(); selector.selectDynamicFragments.mockClear();
  app = new WorkspaceApplication({ config, agentSettings: settings, businessContext: new BusinessContextService({ createRun }, selector as any),
    executor: { available: async () => true, execute: async turn => { turns.push(turn); return { content: '# ' + turn.stageId, acceptanceCriteria: [{ id: 'AC-1', given: 'Input', when: 'Used', then: 'Works' }] }; } } });
  await app.initialize(); const spec = await app.createSpec({ ticketId: 'WORK-1', title: 'Extension workflow' }); target = { specId: spec.specId, scope: 'shared' };
});
afterEach(async () => { await app.stop(); await rm(home, { recursive: true, force: true }); vi.unstubAllEnvs(); });
async function start() { const flow = await app.getFlow(target); await app.start(target, { stageId: flow.currentStage.id, expectedRevision: flow.currentStage.revision }); await app.whenIdle(); }
async function approve() { const flow = await app.getFlow(target); await app.approve(target, { stageId: flow.currentStage.id, expectedRevision: flow.currentStage.revision }); }

it('creates V3 for SPEC and REQUIREMENTS and inherits the approved parent snapshot', async () => {
  await start(); const specArtifact = await app.artifact(target, 'spec'); expect(parseReferences(specArtifact.content).links).toHaveLength(1);
  await approve(); await start();
  const requirementArtifact = await app.artifact(target, 'requirements'), parsed = parseReferences(requirementArtifact.content);
  const store = (await app.centers.findSpec(target.specId)).store; const record = await (app as any).businessContext.read(store, target, parsed.hash);
  expect(record.snapshot.schemaVersion).toBe(3); expect(record.snapshot.parentSnapshotHashes).toHaveLength(1);
  expect(record.snapshot.inheritance).toBe('local-snapshot'); expect(turns.at(-1)!.prompt).toContain('WORKSPACE_DYNAMIC_CONTEXT');
});

it('fails before main generation when search fails and a fresh Start can retry changed documentation', async () => {
  search.mockRejectedValueOnce(new Error('Documentation provider unavailable')); await start();
  expect(turns).toEqual([]); expect((await app.getFlow(target)).execution.status).toBe('failed');
  await start(); expect((await app.getFlow(target)).execution.status).toBe('waiting_review'); expect(turns).toHaveLength(1);
  expect(createRun).toHaveBeenCalledTimes(2);
});

it('keeps public context reads passive after a ready snapshot', async () => {
  await start(); const counts = [selector.selectConcepts.mock.calls.length, search.mock.calls.length, fetchDocument.mock.calls.length];
  await app.context(target); await app.context(target); await app.getFlow(target);
  expect([selector.selectConcepts.mock.calls.length, search.mock.calls.length, fetchDocument.mock.calls.length]).toEqual(counts);
});
