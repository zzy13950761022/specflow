import { expect, it } from 'vitest';
import { appendReferences, parseReferences } from './references.js';
import type { ReferenceSnapshot, ReferenceSnapshotV3 } from './schemas.js';
import { parseDocumentSource } from './source.js';
const hash = 'a'.repeat(64);
const legacySource = parseDocumentSource('Example developer guide', 'https://docs.example.test/guides/example', null);
const snapshot: ReferenceSnapshot = { schemaVersion: 1, policyVersion: 'plugin-stages-v1', profileId: 'generic-documentation',
  target: { specId: 'REF-1', scope: 'shared' }, authority: { runId: 'd80562dc-e5d1-4cc2-9a68-095e6f1cb83a', stageId: 'spec', revision: 0, phase: 'artifact' },
  inputMode: 'supplement', inheritance: 'none', references: [{ key: 'example-guide', title: legacySource.title, url: legacySource.url, originStageId: 'spec', mode: 'supplemented' }], excerpts: [], parentSnapshotHashes: [] };
it('normalizes footer-boundary whitespace while preserving interior Markdown hard breaks', () => {
  const body = 'First line  \nSecond line\n\nFinal link  ';
  const parsed = parseReferences(appendReferences(body, { hash, snapshot }, 'en'));
  expect(parsed.body).toBe(body.trimEnd()); expect(parsed.body).toContain('First line  \nSecond line');
  expect(parsed.hash).toBe(hash); expect(parsed.links).toHaveLength(1);
});
it('adds ordinary references after the body without a source bundle', () => {
  const content = appendReferences('# Body', { hash, snapshot }, 'zh-CN');
  expect(content).toContain('### 引用说明'); expect(content).toContain('本阶段补充'); expect(content).toContain(legacySource.url); expect(content).not.toContain('"excerpts"');
  expect(parseReferences(content)).toEqual({ body: '# Body', hash, links: [{ title: legacySource.title, url: legacySource.url, source: legacySource }] });
});
it('replaces only the paired Host footer and preserves ordinary body references', () => {
  const body = '# Body\n\n### 引用说明\nAn ordinary user-written paragraph.';
  const once = appendReferences(body, { hash, snapshot }, 'en'), twice = appendReferences(once, { hash, snapshot }, 'en');
  expect(twice).toBe(once); expect(parseReferences(twice).body).toBe(body); expect(twice).toContain('### References');
});
it('formats inherited sources without calling them approved new material', () => {
  const inherited = { ...snapshot, inputMode: 'inherit' as const, references: snapshot.references.map(reference => ({ ...reference, mode: 'inherited' as const })) };
  expect(appendReferences('# Body', { hash, snapshot: inherited }, 'zh-CN')).toContain('沿用上一稿');
});
it('leaves unbound flows untouched and writes a concise no-source note for bound flows', () => {
  expect(appendReferences('  Original\n\n', null, 'en')).toBe('  Original\n\n');
  expect(appendReferences('# Body', { hash, snapshot: { ...snapshot, references: [], inputMode: 'none' } }, 'zh-CN')).toContain('未新增外部资料');
});
it.each(['The implementation uses specflow:references as its metadata namespace.', '~~~html\n<!-- specflow:references:v1 snapshot=' + hash + ' -->\n<!-- /specflow:references -->\n~~~'])
  ('preserves namespace mentions and code examples in an implementation report %#', body => {
    const content = appendReferences(body, { hash, snapshot }, 'en'); expect(parseReferences(content).body).toBe(body);
    expect(parseReferences(content).links.map(link => link.source.sourceId)).toEqual([legacySource.sourceId]);
  });
it.each([
  '<!-- specflow:references:v1 snapshot=wrong -->', '<!-- /specflow:references -->',
  appendReferences('# Body', { hash, snapshot }, 'en') + '\nUnexpected trailing content',
  appendReferences('# Body', { hash, snapshot }, 'en').replace(legacySource.url, 'http://outside.example.test/fake'),
])('rejects malformed or substituted Host references %#', content => { expect(() => parseReferences(content)).toThrow(/reference/i); });
const dynamicSource = parseDocumentSource('New Example Guide', 'https://docs.example.test/guides/dynamic', 'dynamic-doc', ['https://docs.example.test'], 'fixture', 'v1');
const renderedSource = parseDocumentSource(dynamicSource.title, dynamicSource.url, null);
const dynamicSnapshot: ReferenceSnapshotV3 = { schemaVersion: 3, policyVersion: 'generic-documents-v1', target: snapshot.target, authority: snapshot.authority,
  inputMode: 'supplement', inheritance: 'none', references: [{ source: dynamicSource, originStageId: 'spec', mode: 'supplemented' }], excerpts: [], parentSnapshotHashes: [],
  selection: { methodVersion: 'agent-mcp-search-v1', agentProfileId: 'fixture', preparedRunId: snapshot.authority.runId,
    profileDigest: 'b'.repeat(64), inputDigest: 'c'.repeat(64), concepts: [],
    search: { provider: 'fixture', searchTool: 'search', readTool: 'read_document', allowedOrigins: ['https://docs.example.test'], k: 10 },
    catalog: [], documents: [], fetched: [], fragments: [], links: [], noMaterialReason: null } };
it('renders and parses a dynamically discovered configured source without a catalog key', () => {
  const content = appendReferences('# Body', { hash, snapshot: dynamicSnapshot }, 'en');
  expect(content).toContain(dynamicSource.title); expect(content).toContain(dynamicSource.url);
  expect(parseReferences(content)).toEqual({ body: '# Body', hash, links: [{ title: renderedSource.title, url: renderedSource.url, source: renderedSource }] });
});
it('returns dynamic links without a fixed-key projection', () => {
  expect(parseReferences(appendReferences('# Body', { hash, snapshot: dynamicSnapshot }, 'en'))).not.toHaveProperty('keys');
});
it('rejects duplicate dynamic identities and preserves Host markers inside code fences as body text', () => {
  const duplicate = '# Body\n\n<!-- specflow:references:v1 snapshot=' + hash + ' -->\n\n---\n\n### References\n\n' +
    '- [' + dynamicSource.title + '](' + dynamicSource.url + ')\n- [Same Source Again](' + dynamicSource.url + ')\n\n<!-- /specflow:references -->\n';
  expect(() => parseReferences(duplicate)).toThrow(/duplicate/i);
  const markerFence = String.fromCharCode(96).repeat(3), example = markerFence + 'html\n<!-- specflow:references:v1 snapshot=' + hash + ' -->\n<!-- /specflow:references -->\n' + markerFence;
  expect(parseReferences(example)).toEqual({ body: example, links: [] });
});
