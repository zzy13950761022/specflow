import { expect, it } from 'vitest';
import { DynamicDocumentSelectionSchema, DynamicFragmentSelectionSchema, SearchConceptSelectionSchema } from './schemas.js';
import * as policyModule from './policy.js';

it('separates retrieval permissions from keyword routing', () => {
  for (const stage of ['spec', 'requirements', 'design'] as const) expect(policyModule.policy(stage).discover).toBe(true);
  for (const stage of ['develop', 'test', 'build', 'deploy', 'ops', 'e2e_design'] as const) {
    expect(policyModule.policy(stage).discover).toBe(false);
    expect(policyModule.policy(stage).inherit).toBe(true);
  }
  expect(policyModule.policy('build').includeExcerpts).toBe(false);
});
it('does not expose the legacy fixed-key stage policy', () => {
  expect(policyModule).not.toHaveProperty('selectionPolicy');
});
it('accepts an explicit empty result and rejects instructions outside the selection protocol', () => {
  expect(SearchConceptSelectionSchema.parse({ concepts: [], noMaterialReason: 'No generic concept' }).concepts).toEqual([]);
  expect(DynamicDocumentSelectionSchema.safeParse({ documents: [{ documentId: 'one', reason: 'Needed', focus: [] }], noMaterialReason: null }).success).toBe(true);
  expect(DynamicDocumentSelectionSchema.safeParse({ documents: [{ documentId: 'one', reason: 'Needed', focus: [] }], noMaterialReason: null, query: 'private ticket' }).success).toBe(false);
  expect(DynamicFragmentSelectionSchema.safeParse({ fragments: [{ sourceId: 'a'.repeat(64), fragmentId: 'one', reason: 'Needed', markdown: 'Invented' }], links: [], noMaterialReason: null }).success).toBe(false);
});
