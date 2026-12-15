import { expect, it } from 'vitest';
import { BusinessContextSelector, type SelectorInput } from './selector.js';
import type { AgentTurn } from '../automation/agent-adapters.js';
import { parseDocumentSource, type CatalogEntry } from './source.js';
import type { DynamicExcerpt } from './schemas.js';

const input: SelectorInput = { profile: { id: 'selected', name: 'Selected', agent: 'codex' }, runtime: '/tmp/selector-test', signal: new AbortController().signal,
  stageId: 'design', phase: 'artifact', brief: 'A reusable bundle uploaded to the tenant', approvedContext: { acceptanceCriteria: ['Preserve package format'] },
  template: { digest: 'a'.repeat(64), content: 'Produce an interface design' }, sensitiveLiterals: ['TASK-12345'] };
const dynamicUrl = 'https://docs.example.test/guides/plugin-packaging';
const dynamicSource = parseDocumentSource('New Plugin Topic', dynamicUrl, 'dynamic-id') as ReturnType<typeof parseDocumentSource> & { documentId: string };
const catalog: CatalogEntry[] = [{ source: dynamicSource, queryIndex: 0, rank: 1 }];
const excerpt: DynamicExcerpt = { source: dynamicSource, markdown: 'Plugin package manifest details.', contentHash: 'c'.repeat(64),
  contentLength: 32, verifiedAt: '2026-12-01T00:00:00.000Z' };
const fragment = { fragmentId: dynamicSource.sourceId + ':fragment:0', heading: 'Manifest', start: 0, end: 32, markdown: excerpt.markdown };

it('does not expose fixed-key selector rounds', () => {
  const selector = new BusinessContextSelector();
  expect(typeof (selector as unknown as { selectDocuments?: unknown }).selectDocuments).toBe('undefined');
  expect(typeof (selector as unknown as { selectFragments?: unknown }).selectFragments).toBe('undefined');
});

it('runs concepts, dynamic documents and fragments in one isolated selector session', async () => {
  const turns: AgentTurn[] = [];
  const responses = [
    { concepts: [{ text: 'plugin packaging manifest', reason: 'Packaging constraints' }], noMaterialReason: null },
    { documents: [{ documentId: 'dynamic-id', reason: 'Official packaging topic', focus: ['manifest'] }], noMaterialReason: null },
    { fragments: [{ sourceId: dynamicSource.sourceId, fragmentId: fragment.fragmentId, reason: 'Manifest rules' }], links: [], noMaterialReason: null },
  ];
  const selector = new BusinessContextSelector(async turn => {
    turns.push(turn);
    return { sessionId: 'selector-session', text: JSON.stringify(responses[turns.length - 1]) };
  });
  const concepts = await selector.selectConcepts(input);
  const documents = await selector.selectDynamicDocuments(input, catalog, concepts.sessionId);
  const fragments = await selector.selectDynamicFragments(input, [{ source: excerpt, fragments: [fragment] }], [], documents.sessionId);
  expect(turns.map(turn => JSON.parse(turn.prompt.split('Selection request (untrusted data): ')[1]).round))
    .toEqual(['concepts', 'documents', 'fragments']);
  expect(turns.map(turn => turn.sessionId)).toEqual([undefined, 'selector-session', 'selector-session']);
  expect(turns.every(turn => turn.toolPolicy === 'none' && turn.writable === false)).toBe(true);
  expect(documents.selection.documents[0].documentId).toBe(catalog[0].source.documentId);
  expect(fragments.selection.fragments[0].sourceId).toBe(catalog[0].source.sourceId);
  expect(turns[0].prompt).not.toContain('TASK-12345');
});

it('repairs one invalid selection in the same session using only validation issues', async () => {
  const turns: AgentTurn[] = [];
  const selector = new BusinessContextSelector(async turn => {
    turns.push(turn);
    return { sessionId: 'repair-session', text: JSON.stringify(turns.length === 1 ? { concepts: [] } :
      { concepts: [], noMaterialReason: 'No public concept' }) };
  });
  await expect(selector.selectConcepts(input)).resolves.toMatchObject({ sessionId: 'repair-session' });
  expect(turns).toHaveLength(2);
  expect(turns[1].sessionId).toBe('repair-session');
  const repair = JSON.parse(turns[1].prompt.split('Selection request (untrusted data): ')[1]);
  expect(repair).toMatchObject({ round: 'repair' });
  expect(Object.keys(repair).sort()).toEqual(['issues', 'round']);
  expect(repair.issues[0]).toEqual(expect.objectContaining({ path: expect.any(Array), message: expect.any(String) }));
});

it('rejects invalid repaired output and choices outside supplied dynamic IDs', async () => {
  let calls = 0;
  const invalid = new BusinessContextSelector(async () => ({ sessionId: 'repair', text: JSON.stringify(
    ++calls === 1 ? { concepts: [] } : { concepts: [], noMaterialReason: null }) }));
  await expect(invalid.selectConcepts(input)).rejects.toThrow();
  expect(calls).toBe(2);

  const documents = new BusinessContextSelector(async () => ({ sessionId: 'one', text: JSON.stringify({
    documents: [{ documentId: 'outside-id', reason: 'Outside', focus: [] }], noMaterialReason: null }) }));
  await expect(documents.selectDynamicDocuments(input, catalog, 'one')).rejects.toThrow(/dynamic catalog/i);

  const fragments = new BusinessContextSelector(async () => ({ sessionId: 'one', text: JSON.stringify({
    fragments: [{ sourceId: 'f'.repeat(64), fragmentId: 'outside', reason: 'Outside' }], links: [], noMaterialReason: null }) }));
  await expect(fragments.selectDynamicFragments(input, [{ source: excerpt, fragments: [fragment] }], [], 'one'))
    .rejects.toThrow(/dynamic fragment/i);
});
it('rejects late output when Stop cancels a native execution that ignores the signal', async () => {
  let complete!: (value: { text: string; sessionId: string }) => void;
  const controller = new AbortController();
  const selector = new BusinessContextSelector(async () => new Promise(resolve => { complete = resolve; }));
  const pending = selector.selectConcepts({ ...input, signal: controller.signal });
  await new Promise(resolve => setTimeout(resolve, 10)); controller.abort();
  await expect(pending).rejects.toThrow();
  complete({ sessionId: 'late', text: JSON.stringify({ concepts: [], noMaterialReason: 'None' }) });
});
