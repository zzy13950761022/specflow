import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkspaceStore } from '../workspace/store.js';
import { BusinessContextService } from './service.js';
import { appendReferences } from './references.js';
import { parseDocumentSource } from './source.js';
import type { RunAuthority } from '../workspace/application.js';

let home: string, store: WorkspaceStore;
const target = { specId: 'FAILURE-1', scope: 'shared' as const };
const authority = (revision = 0): RunAuthority => ({ runId: randomUUID(), stageId: 'spec', revision, phase: 'artifact' });
const documentSource = (topic: string, id: string) => parseDocumentSource('Official ' + topic,
  `https://docs.example.test/guides/${topic}`, id, ['https://docs.example.test']) as ReturnType<typeof parseDocumentSource> & { documentId: string };
const document = (source = documentSource('extension-contract', 'one'), markdown = 'Official constraint.') => ({ source, markdown,
  contentHash: createHash('sha256').update(markdown).digest('hex'), contentLength: markdown.length, verifiedAt: '2026-12-01T01:00:00.000Z' });
const selectorInput = (run: RunAuthority) => ({ profile: { id: 'profile', name: 'Profile', agent: 'codex' as const }, runtime: join(home, run.runId),
  signal: new AbortController().signal, stageId: run.stageId, phase: run.phase, brief: 'Private request', approvedContext: {},
  template: { digest: 'a'.repeat(64), content: 'Template' }, sensitiveLiterals: ['Private request'] });
function fixture(overrides: { source?: ReturnType<typeof documentSource>; markdown?: string; search?: () => any; fetched?: () => any; documents?: () => any; fragments?: (index: any[]) => any; concepts?: () => any } = {}) {
  const source = overrides.source ?? documentSource('extension-contract', 'one');
  const item = document(source, overrides.markdown);
  const network = { search: vi.fn(async () => overrides.search ? overrides.search() : [{ source, queryIndex: 0, rank: 1 }]),
    fetch: vi.fn(async () => overrides.fetched ? overrides.fetched() : [item]) };
  const client = { createRun: vi.fn(() => network) };
  const selector = { selectConcepts: vi.fn(async () => ({ sessionId: 'one', selection: overrides.concepts ? overrides.concepts() : { concepts: [{ text: 'extension contract', reason: 'Relevant' }], noMaterialReason: null } })),
    selectDynamicDocuments: vi.fn(async () => ({ sessionId: 'one', selection: overrides.documents ? overrides.documents() : { documents: [{ documentId: source.documentId, reason: 'Relevant', focus: [] }], noMaterialReason: null } })),
    selectDynamicFragments: vi.fn(async (_input: unknown, index: any[]) => ({ sessionId: 'one', selection: overrides.fragments ? overrides.fragments(index) : { fragments: [{ sourceId: source.sourceId, fragmentId: index[0].fragments[0].fragmentId, reason: 'Relevant' }], links: [], noMaterialReason: null } })),
  };
  return { service: new BusinessContextService(client, selector as any), client, network, selector, source };
}
async function prepare(f: ReturnType<typeof fixture>, run = authority(), extra: Record<string, unknown> = {}) {
  return f.service.prepare({ store, target, authority: run, pinned: await f.service.pin(run.stageId), parents: [], signal: selectorInput(run).signal, selector: selectorInput(run), ...extra });
}
beforeEach(async () => {
  vi.stubEnv('SPECFLOW_DOCUMENTS_MCP_SERVER', 'test-docs');
  vi.stubEnv('SPECFLOW_DOCUMENTS_ALLOWED_ORIGINS', 'https://docs.example.test');
  home = await mkdtemp(join(tmpdir(), 'dynamic-failures-')); store = new WorkspaceStore(join(home, 'checkout')); await store.initialize();
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); vi.unstubAllEnvs(); });

it.each([
  ['search failure', { search: () => { throw new Error('search failed'); } }, /search failed/],
  ['fetch failure', { fetched: () => { throw new Error('fetch failed'); } }, /fetch failed/],
  ['unsafe concept', { concepts: () => ({ concepts: [{ text: 'PRIVATE-123', reason: 'Copied' }], noMaterialReason: null }) }, /unsafe/i],
  ['outside document ID', { documents: () => ({ documents: [{ documentId: 'outside', reason: 'Forged', focus: [] }], noMaterialReason: null }) }, /catalog/i],
  ['source identity mismatch', { fetched: () => [document(documentSource('other-contract', 'two'))] }, /verification/i],
  ['fragment forgery', { fragments: () => ({ fragments: [{ sourceId: 'f'.repeat(64), fragmentId: 'forged', reason: 'Forged' }], links: [], noMaterialReason: null }) }, /fragment/i],
  ['budget overflow', { markdown: 'x'.repeat(6001) }, /budget/i],
] as const)('rejects %s without producing a ready record', async (_name, overrides, message) => {
  await expect(prepare(fixture(overrides as any))).rejects.toThrow(message);
});

it('allows fresh retries to discover changed documentation while a frozen baseline cannot drift', async () => {
  const first = fixture(); const original = (await prepare(first))!; await first.service.save(store, target, original);
  const changedSource = documentSource('other-contract', 'two');
  const retry = fixture({ source: changedSource }); const changed = (await prepare(retry))!;
  expect(changed.snapshot.references[0].source.sourceId).toBe(changedSource.sourceId);
  const frozen = await retry.service.prepare({ store, target, authority: authority(1), pinned: await retry.service.pin('spec'), parents: [],
    baseline: { store, target, stageId: 'spec', revision: 0, content: appendReferences('# Draft', original, 'en') },
    signal: selectorInput(authority(1)).signal, selector: selectorInput(authority(1)) });
  expect(frozen!.snapshot.references[0].source.sourceId).toBe(first.source.sourceId);
  expect(retry.client.createRun).toHaveBeenCalledOnce();
});

it('reuses frozen reviewed material under new authority without selector or network calls', async () => {
  const originalFixture = fixture(), original = (await prepare(originalFixture))!; await originalFixture.service.save(store, target, original);
  const next = fixture(), run = authority(1);
  const reused = await next.service.prepare({ store, target, authority: run, pinned: await next.service.pin('spec'), parents: [],
    reuse: { stageId: 'spec', revision: 1, phase: 'artifact', snapshotHash: original.hash, sourceRevision: 0, sourcePhase: 'artifact',
      reviewedReferences: [{ snapshotHash: original.hash, sourceIds: original.snapshot.references.map(reference => reference.source.sourceId) }] },
    signal: selectorInput(run).signal, selector: selectorInput(run) });
  expect(reused!.snapshot.authority).toEqual(run); expect(reused!.snapshot.references[0].mode).toBe('inherited');
  expect(next.selector.selectConcepts).not.toHaveBeenCalled(); expect(next.client.createRun).not.toHaveBeenCalled();
});
