import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkspaceStore } from '../workspace/store.js';
import { BusinessContextService } from './service.js';
import { appendReferences, parseReferences } from './references.js';
import { ReferenceSnapshotSchema, ReferenceSnapshotV1Schema, ReferenceSnapshotV2Schema } from './schemas.js';
import { parseDocumentSource } from './source.js';
import type { StageId } from '../core/schemas.js';
import type { RunAuthority } from '../workspace/application.js';

let home: string, store: WorkspaceStore;
const target = { specId: 'DYNAMIC-1', scope: 'shared' as const };
const authority = (stageId: StageId = 'spec', revision = 0, phase: RunAuthority['phase'] = 'artifact'): RunAuthority =>
  ({ runId: randomUUID(), stageId, revision, phase });
const source = (topic = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', documentId = 'portal-1') => parseDocumentSource(
  'Dynamic Developer Guide',
  'https://docs.example.test/guides/' + topic,
  documentId,
) as ReturnType<typeof parseDocumentSource> & { documentId: string };
const fetched = (current = source(), markdown = '# Guide\n\nUse the official extension contract.') => ({
  source: current, markdown, contentHash: createHash('sha256').update(markdown).digest('hex'), contentLength: markdown.length,
  verifiedAt: '2026-12-01T01:00:00.000Z',
});
const context = (run: RunAuthority) => ({ profile: { id: 'profile', name: 'Profile', agent: 'codex' as const },
  runtime: join(home, 'selector', run.runId), signal: new AbortController().signal, stageId: run.stageId, phase: run.phase,
  brief: 'PRIVATE-42 /private/repo https://private.invalid code()', approvedContext: {},
  template: { digest: 'a'.repeat(64), content: 'template' }, sensitiveLiterals: ['PRIVATE-42', '/private/repo'],
});

function harness(options: { concepts?: any; catalog?: any[]; documents?: any; fragments?: (index: any[], links: any[]) => any; document?: ReturnType<typeof fetched> } = {}) {
  const order: string[] = [], calls: unknown[] = [];
  const document = options.document ?? fetched();
  const catalog = options.catalog ?? [{ source: document.source, queryIndex: 0, rank: 1 }];
  const run = {
    search: vi.fn(async (concepts: string[]) => { order.push('search'); calls.push(concepts); return catalog; }),
    fetch: vi.fn(async () => { order.push('fetch'); return [document]; }),
  };
  const client = { createRun: vi.fn(() => run) };
  const selector = {
    selectConcepts: vi.fn(async () => { order.push('concepts'); return { sessionId: 'session', selection: options.concepts ?? { concepts: [{ text: 'extension contract', reason: 'Relevant' }], noMaterialReason: null } }; }),
    selectDynamicDocuments: vi.fn(async () => { order.push('documents'); return { sessionId: 'session', selection: options.documents ?? { documents: [{ documentId: document.source.documentId, reason: 'Relevant', focus: [] }], noMaterialReason: null } }; }),
    selectDynamicFragments: vi.fn(async (_input: unknown, index: any[], links: any[]) => { order.push('fragments'); const selection = options.fragments ? options.fragments(index, links) : {
      fragments: index.map(item => ({ sourceId: item.source.source.sourceId, fragmentId: item.fragments.at(-1).fragmentId, reason: 'Relevant' })),
      links: links.map(item => ({ sourceId: item.source.sourceId, reason: 'Approved' })), noMaterialReason: null,
    }; return { sessionId: 'session', selection }; }),
  };
  return { service: new BusinessContextService(client, selector as any), client, run, selector, order, calls };
}

async function prepare(instance: ReturnType<typeof harness>, run = authority(), parents: any[] = [], baseline?: any) {
  return instance.service.prepare({ store, target, authority: run, pinned: await instance.service.pin(run.stageId), parents,
    ...(baseline ? { baseline } : {}), signal: context(run).signal, selector: context(run) });
}

beforeEach(async () => {
  vi.stubEnv('SPECFLOW_DOCUMENTS_MCP_SERVER', 'test-docs');
  vi.stubEnv('SPECFLOW_DOCUMENTS_ALLOWED_ORIGINS', 'https://docs.example.test');
  home = await mkdtemp(join(tmpdir(), 'dynamic-context-')); store = new WorkspaceStore(join(home, 'checkout')); await store.initialize();
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); vi.unstubAllEnvs(); });

it('pins stage-only policy without reading a private configuration file', async () => {
  const { service } = harness();
  expect(await service.pin('spec')).toMatchObject({ policy: { discover: true, inherit: false, includeExcerpts: true } });
  expect(await service.pin('build')).toMatchObject({ policy: { discover: false, inherit: true, includeExcerpts: false } });
});

it.each(['spec', 'requirements', 'design'] as const)(
  'runs concepts, search, documents, fetch, fragments for %s and stores an unseen official page as immutable V3', async stageId => {
  const instance = harness(); const run = authority(stageId); const record = (await prepare(instance, run))!;
  expect(instance.order).toEqual(['concepts', 'search', 'documents', 'fetch', 'fragments']);
  expect(record.snapshot).toMatchObject({ schemaVersion: 3, policyVersion: 'generic-documents-v1', inputMode: 'supplement' });
  expect(record.snapshot.references[0]).toMatchObject({ source: { sourceId: source().sourceId }, mode: 'supplemented' });
  expect((record.snapshot as any).selection.fetched[0]).not.toHaveProperty('markdown');
  const selection = (record.snapshot as any).selection;
  expect(selection.profileDigest).toBe(createHash('sha256').update(JSON.stringify({
    id: 'profile', agent: 'codex', model: undefined, provider: undefined,
  })).digest('hex'));
  expect(selection.inputDigest).toBe(createHash('sha256').update(JSON.stringify({
    target, stageId, phase: 'artifact', brief: context(record.snapshot.authority).brief,
    approvedContext: {}, template: { digest: 'a'.repeat(64), content: 'template' }, parents: [],
  })).digest('hex'));
  await instance.service.save(store, target, record);
  expect((await instance.service.read(store, target, record.hash))!.snapshot).toEqual(record.snapshot);
  expect(instance.order).toHaveLength(5);
});

it('sends only sanitized concepts to the public client', async () => {
  const instance = harness({ concepts: { concepts: [{ text: '  Extension   Contract ', reason: 'PRIVATE-42 because /private/repo' }], noMaterialReason: null } });
  await prepare(instance);
  expect(instance.calls).toEqual([['extension contract']]);
  expect(JSON.stringify(instance.calls)).not.toMatch(/PRIVATE-42|private\/repo|private\.invalid|code|Relevant/);
  const unsafe = harness({ concepts: { concepts: [{ text: 'PRIVATE-42', reason: 'Copied' }], noMaterialReason: null } });
  await expect(prepare(unsafe)).rejects.toThrow(/unsafe/i); expect(unsafe.client.createRun).not.toHaveBeenCalled();
});

it.each([
  ['concepts', { concepts: { concepts: [], noMaterialReason: 'No generic concept' } }],
  ['search', { catalog: [] }],
  ['documents', { documents: { documents: [], noMaterialReason: 'No useful document' } }],
  ['fragments', { fragments: () => ({ fragments: [], links: [], noMaterialReason: 'No useful fragment' }) }],
] as const)('stores an immutable empty V3 for empty %s without unnecessary fetches', async (kind, options) => {
  const instance = harness(options as any); const record = (await prepare(instance))!;
  expect(record.snapshot.schemaVersion).toBe(3); expect(record.snapshot.references).toEqual([]);
  expect((record.snapshot as any).selection.noMaterialReason).toBeTruthy();
  if (kind !== 'fragments') expect(instance.run.fetch).not.toHaveBeenCalled();
  await instance.service.save(store, target, record);
  expect((await instance.service.read(store, target, record.hash))!.hash).toBe(record.hash);
});

it.each(['develop', 'test', 'deploy', 'ops', 'e2e_design'] as const)(
  '%s selects inherited fragments without discovery', async stageId => {
  const firstHarness = harness(), first = (await prepare(firstHarness))!; await firstHarness.service.save(store, target, first);
  const parent = { store, target, stageId: 'spec', revision: 0, content: appendReferences('# Approved', first, 'en') };
  const downstream = harness(); const record = (await prepare(downstream, authority(stageId), [parent]))!;
  expect(downstream.client.createRun).not.toHaveBeenCalled(); expect(record.snapshot.excerpts).toHaveLength(1);
});

it('BUILD selects inherited links without excerpts or discovery', async () => {
  const firstHarness = harness(), first = (await prepare(firstHarness))!; await firstHarness.service.save(store, target, first);
  const parent = { store, target, stageId: 'spec', revision: 0, content: appendReferences('# Approved', first, 'en') };
  const downstream = harness(); const built = (await prepare(downstream, authority('build'), [parent]))!;
  expect(downstream.client.createRun).not.toHaveBeenCalled();
  expect(built.snapshot.excerpts).toEqual([]); expect(built.snapshot.references).toHaveLength(1);
  expect(downstream.selector.selectDynamicFragments.mock.calls.at(-1)![1]).toEqual([]);
});

it('clones a frozen V3 baseline without selector or network calls', async () => {
  const originalHarness = harness(), first = (await prepare(originalHarness))!; await originalHarness.service.save(store, target, first);
  const nextHarness = harness(), nextRun = authority('spec', 1);
  const next = (await prepare(nextHarness, nextRun, [], { store, target, stageId: 'spec', revision: 0, content: appendReferences('# Draft', first, 'en') }))!;
  expect(nextHarness.selector.selectConcepts).not.toHaveBeenCalled(); expect(nextHarness.client.createRun).not.toHaveBeenCalled();
  expect(next.snapshot.schemaVersion).toBe(3); expect((next.snapshot as any).selection).toEqual((first.snapshot as any).selection);
  expect(next.snapshot.references.every(reference => reference.mode === 'inherited')).toBe(true);
});

it('reads and verifies stored V1 and V2 hashes exactly', async () => {
  const legacy = { schemaVersion: 1 as const, policyVersion: 'plugin-stages-v1' as const, profileId: 'generic-documentation', target, authority: authority(),
    inputMode: 'supplement' as const, inheritance: 'none' as const, references: [{ key: 'example-guide' as const, title: 'Example Developer Guide', url: 'https://docs.example.test/guides/example', originStageId: 'spec' as const, mode: 'supplemented' as const }],
    excerpts: [{ key: 'example-guide' as const, markdown: '# Legacy', contentHash: 'a'.repeat(64), versionId: 'v1', language: 'en', deliverableId: 1, buildNo: 1, verifiedAt: '2026-12-01T01:00:00.000Z' }], parentSnapshotHashes: [] };
  const v1 = ReferenceSnapshotV1Schema.parse(legacy);
  const v2 = ReferenceSnapshotV2Schema.parse({ ...legacy, schemaVersion: 2, policyVersion: 'plugin-stages-v2', selection: { methodVersion: 'agent-selector-v1', agentProfileId: 'profile', inputDigest: 'b'.repeat(64), documents: [], fragments: [], links: [], noMaterialReason: null } });
  const instance = harness(), service = instance.service;
  for (const snapshot of [v1, v2]) {
    const hash = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
    const record = { snapshot, hash }; await service.save(store, target, record);
    expect((await service.read(store, target, hash))!.snapshot).toEqual(snapshot);
    const content = appendReferences('# Legacy approved', record, 'en');
    const baselineRun = authority('spec', 1);
    const baseline = (await prepare(instance, baselineRun, [], { store, target, stageId: 'spec', revision: 0, content }))!;
    expect(baseline.snapshot.schemaVersion).toBe(snapshot.schemaVersion);
    if (snapshot.schemaVersion === 2 && baseline.snapshot.schemaVersion === 2) expect(baseline.snapshot.selection).toEqual(snapshot.selection);
    const reuseRun = authority('spec', 2), reviewed = parseReferences(content);
    const reused = await service.prepare({ store, target, authority: reuseRun, pinned: await service.pin('spec'), parents: [],
      reuse: { stageId: 'spec', revision: 2, phase: 'artifact', snapshotHash: hash, sourceRevision: 0, sourcePhase: 'artifact',
        reviewedReferences: [{ snapshotHash: hash, sourceIds: reviewed.links.map(link => link.source.sourceId) }] },
      signal: context(reuseRun).signal, selector: context(reuseRun) });
    expect(reused!.snapshot.schemaVersion).toBe(snapshot.schemaVersion);
    if (snapshot.schemaVersion === 2 && reused!.snapshot.schemaVersion === 2) expect(reused!.snapshot.selection).toEqual(snapshot.selection);
  }
});

it('offers distinct approved excerpts from the same source and deduplicates only byte-identical versions', async () => {
  const baseHarness = harness(), base = (await prepare(baseHarness))!;
  const make = async (stageId: 'spec' | 'requirements', markdown: string) => {
    const snapshot = ReferenceSnapshotSchema.parse({ ...base.snapshot, authority: authority(stageId), excerpts: (base.snapshot as any).excerpts.map((entry: any) => ({ ...entry, markdown })) });
    const record = { snapshot, hash: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex') }; await baseHarness.service.save(store, target, record);
    return { store, target, stageId, revision: 0, content: appendReferences('# Approved', record, 'en') };
  };
  const parents = [await make('spec', 'First approved constraint.'), await make('requirements', 'Second approved constraint.')];
  let offered = 0; const downstream = harness({ fragments: index => { offered = index.length; return { fragments: index.map(item => ({ sourceId: item.source.source.sourceId, fragmentId: item.fragments[0].fragmentId, reason: 'Approved' })), links: [], noMaterialReason: null }; } });
  await prepare(downstream, authority('develop'), parents); expect(offered).toBe(2);
});

it('does not run a document search when no provider is configured', async () => {
  vi.stubEnv('SPECFLOW_DOCUMENTS_MCP_SERVER', '');
  vi.stubEnv('SPECFLOW_DOCUMENTS_ALLOWED_ORIGINS', '');
  const instance = harness();
  const record = (await prepare(instance))!;
  expect(instance.client.createRun).not.toHaveBeenCalled();
  expect(record.snapshot.references).toEqual([]);
  expect((record.snapshot as any).selection.search).toMatchObject({ provider: 'none', allowedOrigins: [] });
});
