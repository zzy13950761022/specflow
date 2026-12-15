import { expect, it } from 'vitest';
import { sanitizeSearchConcepts } from './search-concepts.js';

it('normalizes generic concepts without sending reasons', () => {
  expect(sanitizeSearchConcepts([
    { text: '  plugin   packaging manifest ', reason: 'local-only reason' },
    { text: 'Plugin Packaging Manifest', reason: 'duplicate' },
  ], ['TASK-12345'])).toEqual([{ text: 'plugin packaging manifest', reason: 'local-only reason' }]);
});
it('accepts comma-separated public object/action phrases while preserving private-literal checks', () => {
  const text='Content Catalogs creating, adding, and removing catalogs from a store';
  expect(sanitizeSearchConcepts([{text,reason:'Local relevance'}],[])[0].text).toBe('content catalogs creating adding and removing catalogs from a store');
  expect(()=>sanitizeSearchConcepts([{text:'Acme Private content catalogs',reason:'Private'}],['Acme, Private'])).toThrow(/unsafe/i);
});

it.each(['TASK-12345 plugin', 'https docs example test', 'customer@example.com', '10.1.2.3', 'A'.repeat(32)])(
  'rejects unsafe public query material: %s', text => {
    expect(() => sanitizeSearchConcepts([{ text, reason: 'unsafe' }], ['TASK-12345'])).toThrow(/search concept/i);
  },
);
