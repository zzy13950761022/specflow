import { expect, it } from 'vitest';
import { ReferenceSnapshotV3Schema, type ReferenceSnapshot } from './schemas.js';
import { parseDocumentSource } from './source.js';
import { snapshotExcerpts, snapshotReferences } from './snapshot-material.js';

const authority = { runId: 'd80562dc-e5d1-4cc2-9a68-095e6f1cb83a', stageId: 'spec' as const, revision: 0, phase: 'artifact' as const };
const target = { specId: 'MATERIAL-1', scope: 'shared' as const };
const markdown = 'Example documentation rules.';
const source = parseDocumentSource('Example Guide', 'https://docs.example.test/guides/example', null);
const reference = { key: 'example-guide', title: source.title, url: source.url, originStageId: 'spec' as const, mode: 'supplemented' as const };
const excerpt = { key: 'example-guide', markdown, contentHash: 'a'.repeat(64), versionId: 'v1', language: 'en', deliverableId: 1, buildNo: 2, verifiedAt: '2026-12-01T00:00:00.000Z' };
const v1: ReferenceSnapshot = { schemaVersion: 1, policyVersion: 'plugin-stages-v1', profileId: 'generic-documentation', target, authority,
  inputMode: 'supplement', inheritance: 'none', references: [reference], excerpts: [excerpt], parentSnapshotHashes: [] };
const v2: ReferenceSnapshot = { ...v1, schemaVersion: 2, policyVersion: 'plugin-stages-v2', selection: {
  methodVersion: 'agent-selector-v1', agentProfileId: 'fixture', inputDigest: 'b'.repeat(64), documents: [], fragments: [], links: [], noMaterialReason: null,
} };
const dynamicSource = parseDocumentSource('Example Guide', 'https://docs.example.test/guides/example', 'example-guide', ['https://docs.example.test'], 'fixture', 'v1');
const dynamicReference = { source: dynamicSource, originStageId: 'spec' as const, mode: 'supplemented' as const };
const dynamicExcerpt = { source: dynamicSource, markdown, contentHash: 'a'.repeat(64), contentLength: markdown.length, verifiedAt: '2026-12-01T00:00:00.000Z' };
const v3 = ReferenceSnapshotV3Schema.parse({ schemaVersion: 3, policyVersion: 'generic-documents-v1', target, authority,
  inputMode: 'supplement', inheritance: 'none', references: [dynamicReference], excerpts: [dynamicExcerpt], parentSnapshotHashes: [],
  selection: { methodVersion: 'agent-mcp-search-v1', agentProfileId: 'fixture', preparedRunId: authority.runId, profileDigest: 'c'.repeat(64), inputDigest: 'd'.repeat(64),
    concepts: [], search: { provider: 'fixture', searchTool: 'search', readTool: 'read_document', allowedOrigins: ['https://docs.example.test'], k: 10 },
    catalog: [], documents: [], fetched: [], fragments: [], links: [], noMaterialReason: null },
});
it.each([v1, v2])('normalizes legacy references and excerpts using their saved links', snapshot => {
  expect(snapshotReferences(snapshot)).toEqual([{ source, originStageId: 'spec', mode: 'supplemented' }]);
  expect(snapshotExcerpts(snapshot)).toEqual([{ source, markdown, contentHash: 'a'.repeat(64), contentLength: null, verifiedAt: excerpt.verifiedAt }]);
});
it('returns V3 reference and excerpt material unchanged', () => {
  expect(snapshotReferences(v3)).toBe(v3.references); expect(snapshotExcerpts(v3)).toBe(v3.excerpts);
});
