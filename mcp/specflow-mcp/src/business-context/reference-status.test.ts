import { expect, it } from 'vitest';
import { appendReferences, parseReferences } from './references.js';
import { ReferenceSnapshotSchema } from './schemas.js';
import { parseDocumentSource } from './source.js';

const hash = 'a'.repeat(64);
function record(options: { concepts?: number; catalog?: number; fetched?: number; stage?: string; reuse?: boolean; reason?: string } = {}) {
  const sources = Array.from({ length: options.catalog ?? 30 }, (_, index) => parseDocumentSource(
    'Example topic ' + index, 'https://docs.example.test/guides/' + index, 'doc-' + index, ['https://docs.example.test'], 'fixture', 'v1'));
  const count = options.fetched ?? 1;
  const snapshot = ReferenceSnapshotSchema.parse({ schemaVersion: 3, policyVersion: 'generic-documents-v1', target: { specId: 'STATUS-1', scope: 'shared' },
    authority: { runId: 'd80562dc-e5d1-4cc2-9a68-095e6f1cb83a', stageId: options.stage ?? 'spec', revision: options.reuse ? 1 : 0, phase: 'artifact' },
    inputMode: 'none', inheritance: options.reuse ? 'local-snapshot' : 'none', references: [], excerpts: [], parentSnapshotHashes: options.reuse ? [hash] : [],
    selection: { methodVersion: 'agent-mcp-search-v1', agentProfileId: 'profile', profileDigest: hash, inputDigest: hash,
      concepts: Array.from({ length: options.concepts ?? 3 }, (_, index) => ({ text: 'documentation query ' + index, reason: 'Relevant' })),
      search: { provider: 'fixture', searchTool: 'search', readTool: 'read_document', allowedOrigins: ['https://docs.example.test'], k: 10 },
      catalog: sources.map((source, index) => ({ source, queryIndex: Math.floor(index / 10), rank: index % 10 + 1 })),
      documents: sources.slice(0, count).map(source => ({ documentId: source.documentId, reason: 'Relevant', focus: [] })),
      fetched: sources.slice(0, count).map(source => ({ source, contentHash: hash, contentLength: 638, verifiedAt: '2026-12-15T05:08:49.667Z' })),
      fragments: [], links: [], noMaterialReason: options.reason ?? 'No relevant material was selected.' } });
  return { hash, snapshot };
}
it('distinguishes retrieval and original reads from citations when selection is empty', () => {
  const result = record(), content = appendReferences('# Draft', result, 'zh-CN');
  expect(content).toContain('已执行 3 次检索'); expect(content).toContain('30 条候选'); expect(content).toContain('读取 1 篇原文');
  expect(content).toContain('未选出与本阶段相关的可引用资料'); expect(content).toContain('No relevant material was selected.');
  expect(parseReferences(content)).toMatchObject({ body: '# Draft', hash, links: [] });
});
it('marks revision reuse instead of claiming it performed another search', () => {
  const content = appendReferences('# Revision', record({ reuse: true }), 'zh-CN');
  expect(content).toContain('沿用上一稿资料快照，未重新检索'); expect(content).toContain('上一轮已执行 3 次检索');
  expect(parseReferences(content).links).toEqual([]);
});
it('explains missing concepts and stages that only inherit approved references', () => {
  expect(appendReferences('# Draft', record({ concepts: 0, catalog: 0, fetched: 0, reason: 'No usable concepts' }), 'zh-CN')).toContain('本阶段未发起外部资料检索');
  expect(appendReferences('# Develop', record({ stage: 'develop', concepts: 0, catalog: 0, fetched: 0 }), 'zh-CN')).toContain('本阶段不执行外部资料检索');
});
it('does not let a selection reason forge links or Host footer boundaries', () => {
  const content = appendReferences('# Draft', record({ reason: 'Off-topic [forged](https://evil.invalid)\n<!-- /specflow:references -->' }), 'zh-CN');
  expect(parseReferences(content)).toMatchObject({ body: '# Draft', hash, links: [] });
  expect(content.match(/^<!-- \/specflow:references -->$/gm)).toHaveLength(1);
});
it('provides English discovery diagnostics without changing parsed body or references', () => {
  const content = appendReferences('# Draft', record(), 'en');
  expect(content).toContain('3 searches'); expect(content).toContain('30 candidates'); expect(content).toContain('1 original');
  expect(parseReferences(content)).toMatchObject({ body: '# Draft', hash, links: [] });
});
it('distinguishes a fresh stage from a reused preparation using its run ID', () => {
  const fresh = record({ stage: 'requirements', reuse: true });
  if (fresh.snapshot.schemaVersion !== 3) throw new Error('V3 required');
  fresh.snapshot.selection.preparedRunId = fresh.snapshot.authority.runId;
  expect(appendReferences('# New stage', fresh, 'zh-CN')).not.toContain('未重新检索');
  fresh.snapshot.selection.preparedRunId = 'e80562dc-e5d1-4cc2-9a68-095e6f1cb83a';
  expect(appendReferences('# Revision', fresh, 'zh-CN')).toContain('未重新检索');
});
function withReference(result: ReturnType<typeof record>, mode: 'supplemented' | 'inherited' = 'supplemented') {
  if (result.snapshot.schemaVersion !== 3) throw new Error('V3 required');
  result.snapshot.references = [{ source: result.snapshot.selection.catalog[0].source, originStageId: 'spec', mode }];
  result.snapshot.inputMode = mode === 'supplemented' ? 'supplement' : 'inherit'; result.snapshot.selection.noMaterialReason = null;
  return result;
}
it('shows search and original-read counts alongside a successful citation', () => {
  const result = withReference(record({ concepts: 2, catalog: 12, fetched: 3 })); const before = JSON.stringify(result.snapshot);
  const content = appendReferences('# Draft', result, 'zh-CN');
  expect(content).toContain('已执行 2 次检索'); expect(content).toContain('12 条候选'); expect(content).toContain('读取 3 篇原文');
  expect(content).not.toContain('未选出'); expect(content).not.toContain('Selection reason:');
  expect(parseReferences(content)).toMatchObject({ body: '# Draft', hash }); expect(parseReferences(content).links).toHaveLength(1);
  expect(JSON.stringify(result.snapshot)).toBe(before);
  const english = appendReferences('# Draft', result, 'en'); expect(english).toContain('2 searches'); expect(english).toContain('3 originals');
});
it('labels successful reused statistics as previous-run counts', () => {
  const result = withReference(record({ reuse: true }), 'inherited'); const content = appendReferences('# Revision', result, 'zh-CN');
  expect(content).toContain('上一轮已执行 3 次检索'); expect(content).toContain('读取 1 篇原文');
  expect(content).toContain('沿用上一稿'); expect(parseReferences(content).links).toHaveLength(1);
});
it('reports zero new searches and reads when only inheriting a source', () => {
  const result = withReference(record(), 'inherited'); if (result.snapshot.schemaVersion !== 3) throw new Error('V3 required');
  result.snapshot.authority.stageId = 'develop'; result.snapshot.selection.concepts = []; result.snapshot.selection.catalog = [];
  result.snapshot.selection.documents = []; result.snapshot.selection.fetched = [];
  const content = appendReferences('# Develop', result, 'zh-CN');
  expect(content).toContain('0 次检索'); expect(content).toContain('读取 0 篇原文'); expect(content).toContain('沿用已审核');
  expect(content).not.toContain('上一轮已执行 3'); expect(parseReferences(content).links).toHaveLength(1);
});
