import { expect, it } from 'vitest';
import { ReferenceSnapshotSchema, ReferenceSnapshotV1Schema, ReferenceSnapshotV2Schema } from './schemas.js';
import { parseDocumentSource } from './source.js';

const runId = 'd80562dc-e5d1-4cc2-9a68-095e6f1cb83a';
const authority = { runId, stageId: 'spec' as const, revision: 0, phase: 'artifact' as const };
const target = { specId: 'GENERIC-1', scope: 'shared' as const };
const example = { key: 'example-guide', title: 'Example developer guide', url: 'https://docs.example.test/guides/example', originStageId: 'spec' as const, mode: 'supplemented' as const };
const v1 = { schemaVersion: 1 as const, policyVersion: 'plugin-stages-v1' as const, profileId: 'generic-documentation', target, authority,
  inputMode: 'supplement' as const, inheritance: 'none' as const, references: [example], excerpts: [], parentSnapshotHashes: [] };
const v2 = { ...v1, schemaVersion: 2 as const, policyVersion: 'plugin-stages-v2' as const,
  selection: { methodVersion: 'agent-selector-v1' as const, agentProfileId: 'fixture', inputDigest: 'b'.repeat(64), documents: [], fragments: [], links: [], noMaterialReason: 'No selected excerpts' } };
const source = (index = 1) => parseDocumentSource('Example Guide ' + index,
  'https://docs.example.test/guides/' + index, 'guide-' + index, ['https://docs.example.test'], 'fixture', 'v1');
const baseSelection = { methodVersion: 'agent-mcp-search-v1' as const, agentProfileId: 'fixture', preparedRunId: runId,
  profileDigest: 'a'.repeat(64), inputDigest: 'b'.repeat(64), concepts: [{ text: 'developer guide', reason: 'Relevant' }],
  search: { provider: 'fixture', searchTool: 'search', readTool: 'read_document', allowedOrigins: ['https://docs.example.test'], k: 10 },
  catalog: [], documents: [], fetched: [], fragments: [], links: [], noMaterialReason: 'No relevant material' };
const v3 = { schemaVersion: 3 as const, policyVersion: 'generic-documents-v1' as const, target, authority,
  inputMode: 'none' as const, inheritance: 'none' as const, references: [], excerpts: [], parentSnapshotHashes: [], selection: baseSelection };

it('parses historical generic V1 and V2 snapshots without adding enumerable fields', () => {
  for (const snapshot of [v1, v2]) expect(ReferenceSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  expect(ReferenceSnapshotV1Schema.parse(v1)).toEqual(v1);
  expect(ReferenceSnapshotV2Schema.parse(v2)).toEqual(v2);
  expect(JSON.stringify(ReferenceSnapshotSchema.parse(v1))).toBe(JSON.stringify(v1));
  expect(JSON.stringify(ReferenceSnapshotSchema.parse(v2))).toBe(JSON.stringify(v2));
});
it('accepts a minimal provider-neutral V3 snapshot', () => { expect(ReferenceSnapshotSchema.parse(v3)).toEqual(v3); });
it('rejects selected document IDs outside the configured search results', () => {
  const invalid = { ...v3, selection: { ...baseSelection, documents: [{ documentId: 'outside', reason: 'Outside', focus: [] }] } };
  expect(() => ReferenceSnapshotSchema.parse(invalid)).toThrow(/outside the configured catalog/i);
});
it('rejects duplicate catalog source identities', () => {
  const entry = { source: source(), queryIndex: 0, rank: 1 };
  expect(() => ReferenceSnapshotSchema.parse({ ...v3, selection: { ...baseSelection, catalog: [entry, entry] } })).toThrow(/duplicate catalog source/i);
});
it('rejects more than six selected documents', () => {
  const catalog = Array.from({ length: 7 }, (_, index) => ({ source: source(index + 1), queryIndex: 0, rank: index + 1 }));
  const documents = catalog.map(item => ({ documentId: item.source.documentId!, reason: 'Relevant', focus: [] }));
  expect(() => ReferenceSnapshotSchema.parse({ ...v3, selection: { ...baseSelection, catalog, documents } })).toThrow();
});
it('rejects a source ID inconsistent with the URL identity', () => {
  const entry = { source: { ...source(), sourceId: 'f'.repeat(64) }, queryIndex: 0, rank: 1 };
  expect(() => ReferenceSnapshotSchema.parse({ ...v3, selection: { ...baseSelection, catalog: [entry] } })).toThrow(/identity mismatch/i);
});
