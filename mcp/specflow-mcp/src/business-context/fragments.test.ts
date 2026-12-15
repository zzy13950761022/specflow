import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { indexDynamicFragments, extractDynamicFragments } from './fragments.js';
import * as fragmentModule from './fragments.js';
import type { DynamicExcerpt } from './schemas.js';
import { parseDocumentSource } from './source.js';

const fence = String.fromCharCode(96).repeat(3);
it('does not expose fixed-key fragment helpers', () => {
  expect(fragmentModule).not.toHaveProperty('indexFragments');
  expect(fragmentModule).not.toHaveProperty('extractFragments');
});
const dynamicDocument = (markdown: string, topic = '2b73a3e688814a949c5ac1aa4753c130', version = 'v1'): DynamicExcerpt => {
  const source = parseDocumentSource('Dynamic Extension Topic',
    'https://docs.example.test/guides/' + topic,
    'dynamic-' + topic, ['https://docs.example.test'], 'fixture', version);
  return { source, markdown, contentHash: createHash('sha256').update(markdown).digest('hex'), contentLength: markdown.length,
    verifiedAt: '2026-12-01T01:00:00.000Z' };
};

it('indexes and extracts exact dynamic-source fragments with stable sourceId-bound IDs', () => {
  const codeText = fence + 'json\n{\n\n  "name": "plugin"\n}\n' + fence;
  const source = dynamicDocument('# Packaging\n\nFirst paragraph.\n\n' + codeText + '\n\nLast paragraph.');
  const index = indexDynamicFragments([source]);
  expect(index).toEqual(indexDynamicFragments([source]));
  expect(index[0].fragments.every(item => item.fragmentId.startsWith(source.source.sourceId + ':'))).toBe(true);
  expect(index[0].fragments[2].markdown).toBe(codeText);
  const choice = { sourceId: source.source.sourceId, fragmentId: index[0].fragments[2].fragmentId, reason: 'Package format' };
  expect(extractDynamicFragments(index, [choice])).toEqual([{ ...source, markdown: codeText }]);
  expect(() => extractDynamicFragments(index, [{ ...choice, fragmentId: 'forged' }])).toThrow(/fragment/i);
  expect(() => extractDynamicFragments(index, [choice, choice])).toThrow(/duplicate/i);
});

it('enforces dynamic per-source and total excerpt budgets across verified source versions', () => {
  const first = dynamicDocument('a'.repeat(4000));
  const sameSource = dynamicDocument('b'.repeat(4000), '2b73a3e688814a949c5ac1aa4753c130', 'v2');
  const sameIndex = indexDynamicFragments([first, sameSource]);
  expect(() => extractDynamicFragments(sameIndex, sameIndex.map(item => ({ sourceId: item.source.source.sourceId,
    fragmentId: item.fragments[0].fragmentId, reason: 'Relevant' })))).toThrow(/budget/i);

  const documents = Array.from({ length: 5 }, (_, index) => dynamicDocument('x'.repeat(5000), (index + 10).toString(16).padStart(32, '0')));
  const index = indexDynamicFragments(documents);
  const choices = index.map(item => ({ sourceId: item.source.source.sourceId, fragmentId: item.fragments[0].fragmentId, reason: 'Relevant' }));
  expect(() => extractDynamicFragments(index, choices)).toThrow(/budget/i);
  expect(extractDynamicFragments(index, choices.slice(0, 4))).toHaveLength(4);
});
