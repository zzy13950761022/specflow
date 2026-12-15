import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceApplication, type WorkspaceTurn } from './application.js';
import { WorkspaceConfig } from './config.js';
import { AgentSettingsStore } from '../automation/agent-settings.js';
import { BusinessContextService } from '../business-context/service.js';
import { BusinessContextSelector } from '../business-context/selector.js';
import { parseReferences } from '../business-context/references.js';
import { parseDocumentSource } from '../business-context/source.js';
import type { AgentTurn } from '../automation/agent-adapters.js';
import type { FlowTarget } from './models.js';
import { runGit } from './git-command.js';

let home: string, app: WorkspaceApplication, config: WorkspaceConfig, target: FlowTarget, service: BusinessContextService;
const selectorTurns: AgentTurn[] = [], mainTurns: WorkspaceTurn[] = [], order: string[] = [];
const source = parseDocumentSource('Dynamic Packaging Guide',
  'https://docs.example.test/guides/packaging',
  'example-dynamic', ['https://docs.example.test'], 'fixture', 'v1') as ReturnType<typeof parseDocumentSource> & { documentId: string };
const markdown = '# Packaging\n\nEXACT_DYNAMIC_SOURCE_CONTENT';
const search = vi.fn(async () => { order.push('search'); return [{ source, queryIndex: 0, rank: 1 }]; });
const fetchDocument = vi.fn(async () => { order.push('fetch'); return [{ source, markdown, contentHash: createHash('sha256').update(markdown).digest('hex'),
  contentLength: markdown.length, verifiedAt: '2026-12-01T01:00:00.000Z' }]; });
const createRun = vi.fn(() => ({ search, fetch: fetchDocument }));
const selectTurn = async (turn: AgentTurn) => {
  selectorTurns.push(turn);
  const request = JSON.parse(turn.prompt.split('Selection request (untrusted data): ')[1]); order.push(request.round);
  if (request.round === 'concepts') return { sessionId: 'independent-selector', text: JSON.stringify({ concepts: [{ text: 'plugin packaging', reason: 'Relevant' }], noMaterialReason: null }) };
  if (request.round === 'documents') return { sessionId: 'independent-selector', text: JSON.stringify({ documents: [{ documentId: source.documentId, reason: 'Relevant', focus: ['format'] }], noMaterialReason: null }) };
  return { sessionId: 'independent-selector', text: JSON.stringify({ fragments: request.documents.map((item: any) => ({ sourceId: item.source.sourceId, fragmentId: item.fragments.at(-1).fragmentId, reason: 'Relevant' })), links: request.links.map((item: any) => ({ sourceId: item.source.sourceId, reason: 'Approved' })), noMaterialReason: null }) };
};
const select = vi.fn(selectTurn);

beforeEach(async () => {
  vi.stubEnv('SPECFLOW_DOCUMENTS_MCP_SERVER', 'test-docs');
  vi.stubEnv('SPECFLOW_DOCUMENTS_ALLOWED_ORIGINS', 'https://docs.example.test');
  home = await mkdtemp(join(tmpdir(), 'selector-workspace-v3-')); config = new WorkspaceConfig(home);
  const settings = new AgentSettingsStore(home);
  await settings.save({ revision: 0, defaultProfileId: 'fixture', profiles: [{ id: 'fixture', name: 'Fixture', agent: 'codex', command: process.execPath }] });
  selectorTurns.length = 0; mainTurns.length = 0; order.length = 0; select.mockReset(); select.mockImplementation(selectTurn); createRun.mockClear(); search.mockClear(); fetchDocument.mockClear();
  service = new BusinessContextService({ createRun }, new BusinessContextSelector(turn => select(turn)));
  app = new WorkspaceApplication({ config, agentSettings: settings, businessContext: service, executor: { available: async () => true, execute: async turn => { order.push('main-agent'); mainTurns.push(turn); return { content: '# Stage artifact', acceptanceCriteria: [{ id: 'AC-1', given: 'A bundle', when: 'Uploaded', then: 'Validated' }] }; } } });
  await app.initialize(); const spec = await app.createSpec({ ticketId: 'SELECT-1', title: 'Reusable tenant bundle', description: 'Keep bundle format' });
  target = { specId: spec.specId, scope: 'shared' };
});
afterEach(async () => { await app.stop(); await rm(home, { recursive: true, force: true }); vi.unstubAllEnvs(); });
async function start() { const flow = await app.getFlow(target); await app.start(target, { stageId: flow.currentStage.id, expectedRevision: flow.currentStage.revision }); await app.whenIdle(); }
async function remoteSpec(name = 'Private Center Name') {
  const seed = join(home, 'remote-seed'), bare = join(home, 'remote.git'); await mkdir(seed);
  await runGit(seed, ['init', '-b', 'main']); await writeFile(join(seed, 'README.md'), '# Remote');
  await runGit(seed, ['add', '.']); await runGit(seed, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'Initial']);
  await runGit(home, ['clone', '--bare', seed, bare]);
  const center = await app.addCenter({ name, url: bare, branch: 'main' });
  const spec = await app.createSpec({ ticketId: 'REMOTE-SELECT-1', title: 'Remote reusable bundle', remoteId: center.remoteId });
  target = { specId: spec.specId, scope: 'shared' };
  return center;
}

it('starts without business-context.json, prepares V3 before coding lock, and keeps context reads passive', async () => {
  const original = config.sharedContext.bind(config); vi.spyOn(config, 'sharedContext').mockImplementation(async (...args) => { order.push('coding-lock'); return original(...args); });
  await expect(readFile(join(home, 'business-context.json'), 'utf8')).rejects.toThrow();
  await start();
  expect(order).toEqual(['concepts', 'search', 'documents', 'fetch', 'fragments', 'coding-lock', 'main-agent']);
  expect(mainTurns).toHaveLength(1); expect(mainTurns[0].prompt).toContain('EXACT_DYNAMIC_SOURCE_CONTENT');
  const selectorContext = JSON.parse(selectorTurns[0].prompt.match(/Host stage context: (.+)\n\n/)![1]);
  expect(selectorTurns[0].profile.id).toBe('fixture');
  expect(selectorContext).toMatchObject({ stageId: 'spec', phase: 'artifact',
    brief: 'Reusable tenant bundle\nKeep bundle format', approvedContext: { acceptanceCriteria: [], artifacts: [] },
    template: { digest: expect.stringMatching(/^[a-f0-9]{64}$/), content: expect.any(String) } });
  expect(selectorTurns[0].runtime).not.toBe(mainTurns[0].runtime);
  const artifact = await app.artifact(target, 'spec'), parsed = parseReferences(artifact.content);
  const store = (await app.centers.findSpec(target.specId)).store;
  expect((await service.read(store, target, parsed.hash!))!.snapshot.schemaVersion).toBe(3);
  await app.context(target); await app.context(target); await app.getFlow(target);
  expect(selectorTurns).toHaveLength(3); expect(createRun).toHaveBeenCalledOnce();
});

it('enables dynamic context by default for a remote Workspace without a binding file', async () => {
  const center = await remoteSpec();
  await expect(readFile(join(home, 'business-context.json'), 'utf8')).rejects.toThrow();
  await start();
  expect(order).toEqual(['concepts', 'search', 'documents', 'fetch', 'fragments', 'main-agent']);
  expect(search.mock.calls.at(-1)?.[0]).toEqual(['plugin packaging']);
  expect(JSON.stringify(search.mock.calls)).not.toContain(center.name);
  expect(mainTurns).toHaveLength(1);
});

it('keeps remote Center names in the Host-only sensitive set and out of public MCP queries', async () => {
  await remoteSpec();
  select.mockImplementationOnce(async turn => {
    selectorTurns.push(turn); order.push('concepts');
    return { sessionId: 'independent-selector', text: JSON.stringify({
      concepts: [{ text: 'private center name', reason: 'Local abstraction attempt' }], noMaterialReason: null,
    }) };
  });
  await start();
  expect((await app.getFlow(target)).execution.status).toBe('failed');
  expect(search).not.toHaveBeenCalled();
  expect(mainTurns).toEqual([]);
});

it.each(['local', 'remote'] as const)('keeps known coding repository names out of public MCP queries for %s shared Workspace', async scope => {
  const remoteId = scope === 'remote' ? (await remoteSpec()).remoteId : 'local';
  await config.importCodingPresets(remoteId, { schemaVersion: 1, repositories: [{
    name: 'Ignored display name', url: 'https://git.example.test/private/private-adapter.git',
  }] });
  select.mockImplementationOnce(async turn => {
    selectorTurns.push(turn); order.push('concepts');
    return { sessionId: 'independent-selector', text: JSON.stringify({
      concepts: [{ text: 'private-adapter', reason: 'Local repository name' }], noMaterialReason: null,
    }) };
  });
  await start();
  expect((await app.getFlow(target)).execution.status).toBe('failed');
  expect(search).not.toHaveBeenCalled();
  expect(mainTurns).toEqual([]);
});

it('reuses the frozen V3 selection on Revise without selector or network calls', async () => {
  await start(); const selectionCount = selectorTurns.length;
  const store = (await app.centers.findSpec(target.specId)).store;
  const firstHash = parseReferences((await app.artifact(target, 'spec')).content).hash!;
  await app.revise(target, { stageId: 'spec', expectedRevision: 0, comment: 'Clarify format' }); await app.whenIdle();
  expect(selectorTurns).toHaveLength(selectionCount); expect(createRun).toHaveBeenCalledOnce(); expect(mainTurns).toHaveLength(2);
  expect((await app.artifact(target, 'spec')).content.match(/### References/g)).toHaveLength(1);
  const secondHash = parseReferences((await app.artifact(target, 'spec')).content).hash!;
  const second = (await service.read(store, target, secondHash))!;
  expect(second.snapshot.parentSnapshotHashes).toEqual([firstHash]);
  await app.reject(target, { stageId: 'spec', expectedRevision: 1, comment: 'Correct the draft' }); await app.whenIdle();
  expect(selectorTurns).toHaveLength(selectionCount); expect(createRun).toHaveBeenCalledOnce(); expect(mainTurns).toHaveLength(3);
  const thirdHash = parseReferences((await app.artifact(target, 'spec')).content).hash!;
  expect((await service.read(store, target, thirdHash))!.snapshot.parentSnapshotHashes).toEqual([secondHash]);
});

it('moves invalid repaired selector output to the existing failed state before main generation', async () => {
  select.mockImplementation(async turn => {
    selectorTurns.push(turn); order.push('concepts');
    return { sessionId: 'invalid-selector', text: JSON.stringify({ concepts: [] }) };
  });
  await start();
  expect((await app.getFlow(target)).execution.status).toBe('failed');
  expect(select).toHaveBeenCalledTimes(2); expect(createRun).not.toHaveBeenCalled(); expect(mainTurns).toEqual([]);
});

it('rejects a reviewed footer whose dynamic source does not match its frozen snapshot', async () => {
  await start(); const artifact = await app.artifact(target, 'spec'), store = (await app.centers.findSpec(target.specId)).store;
  const other = source.url.replace('/packaging', '/other');
  await store.writeArtifact(target, 'spec.md', artifact.content.replace(source.url, other));
  await app.revise(target, { stageId: 'spec', expectedRevision: 0, comment: 'Clarify format' }); await app.whenIdle();
  expect((await app.getFlow(target)).execution.status).toBe('failed'); expect(mainTurns).toHaveLength(1);
});

it('pause discards a late discovery result without saving a snapshot or generating an artifact', async () => {
  let complete!: (value: { sessionId: string; text: string }) => void;
  select.mockImplementationOnce(async () => new Promise(resolve => { complete = resolve; }));
  await app.start(target, { stageId: 'spec', expectedRevision: 0 });
  for (let i = 0; !complete && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 5));
  expect(complete).toBeDefined(); const flow = await app.getFlow(target);
  await app.pause(target, { stageId: 'spec', expectedRevision: 0, expectedPhase: flow.phase, expectedRunId: flow.execution.runId });
  complete({ sessionId: 'late', text: JSON.stringify({ concepts: [], noMaterialReason: 'None' }) }); await app.whenIdle();
  expect(mainTurns).toEqual([]); expect((await app.getFlow(target)).execution.status).toBe('interrupted');
  const store = (await app.centers.findSpec(target.specId)).store;
  expect(await readdir(store.localPath(target, 'business-context/snapshots')).catch(() => [])).toEqual([]);
});
