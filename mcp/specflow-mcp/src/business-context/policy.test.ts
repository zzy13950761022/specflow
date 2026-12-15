import { describe, expect, it } from 'vitest';
import { WORKSPACE_STAGE_IDS, type StageId } from '../core/schemas.js';
import { policy } from './policy.js';
import { ReferenceEntrySchema, ReferenceSnapshotSchema, VerifiedExcerptSchema } from './schemas.js';

describe('stage documentation policy', () => {
  const baseline = [
    ['spec', true, false, true], ['requirements', true, true, true], ['design', true, true, true],
    ['develop', false, true, true], ['test', false, true, true], ['build', false, true, false],
    ['deploy', false, true, true], ['ops', false, true, true], ['e2e_design', false, true, true],
  ] as const;
  it.each(baseline)('sets %s discovery and inheritance permissions', (stageId, discover, inherit, includeExcerpts) => {
    expect(policy(stageId)).toEqual({ discover, inherit, includeExcerpts });
  });
  it('covers every workspace stage', () => { expect(baseline.map(([stageId]) => stageId)).toEqual(WORKSPACE_STAGE_IDS); });
});

const hash = 'a'.repeat(64);
const link = { key: 'example-guide', title: 'Example API guide', url: 'https://docs.example.test/guides/api', originStageId: 'spec' as StageId, mode: 'supplemented' };
const excerpt = { key: 'example-guide', markdown: '# API guide', contentHash: hash, versionId: 'v2', language: 'en', deliverableId: 1, buildNo: 2, verifiedAt: '2026-12-01T10:00:00.000Z' };
const legacy = { schemaVersion: 1, policyVersion: 'plugin-stages-v1', profileId: 'generic-documentation', target: { specId: 'SPEC-1', scope: 'shared' },
  authority: { runId: '1d3f07cd-7484-4f9a-95e2-89f2fb2e9ee3', stageId: 'spec', revision: 0, phase: 'artifact' },
  inputMode: 'supplement', inheritance: 'none', references: [link], excerpts: [excerpt], parentSnapshotHashes: [] };

it('keeps older generic reference snapshots readable', () => {
  expect(ReferenceSnapshotSchema.parse(legacy)).toEqual(legacy);
  expect(ReferenceEntrySchema.parse(link)).toEqual(link);
  expect(VerifiedExcerptSchema.parse(excerpt)).toEqual(excerpt);
});
it.each(['http://docs.example.test/guides/api', 'https://user:pass@docs.example.test/guides/api'])('rejects unsafe legacy links: %s', url => {
  expect(() => ReferenceEntrySchema.parse({ ...link, url })).toThrow();
  expect(() => ReferenceSnapshotSchema.parse({ ...legacy, references: [{ ...link, url }] })).toThrow();
});
it('rejects invalid reference titles and content hashes', () => {
  expect(() => ReferenceEntrySchema.parse({ ...link, title: 'guide](https://outside.example.test)' })).toThrow();
  expect(() => VerifiedExcerptSchema.parse({ ...excerpt, contentHash: 'wrong' })).toThrow();
});
