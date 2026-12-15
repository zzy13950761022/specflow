import { expect, it } from 'vitest';
import { SaveTemplateSchema, renderTemplate, templateDigest } from './template-schema.js';
const operation = { requestId: 'save_1', expectedBlobs: { template: null, metadata: null }, templateDigest: 'a'.repeat(64) };
it('preserves raw text and validates byte limits and named placeholders', () => {
  expect(SaveTemplateSchema.parse({ ...operation, content: '  {{title}}\n' }).content).toBe('  {{title}}\n');
  for (const content of ['', ' '.repeat(2), '{{unknown}}', '界'.repeat(44000)]) expect(SaveTemplateSchema.safeParse({ ...operation, content }).success).toBe(false);
  expect(SaveTemplateSchema.safeParse({ ...operation, content: '\\{{unknown}}' }).success).toBe(true);
});
it('renders once and keeps escaped placeholders literal', () => {
  expect(renderTemplate('{{title}} / {{ticketId}} / \\{{title}}', { title: '{{ticketId}}', ticketId: 'ABC' })).toBe('{{ticketId}} / ABC / {{title}}');
  expect(templateDigest('one', 'blueprint-default')).not.toBe(templateDigest('two', 'blueprint-default'));
  expect(templateDigest('one', 'repo-draft')).not.toBe(templateDigest('one', 'repo-curated'));
});
it('validates request IDs, exact Git hash sizes and UTF8 byte boundaries', () => {
  expect(SaveTemplateSchema.safeParse({ ...operation, content: 'a'.repeat(128 * 1024) }).success).toBe(true);
  for (const requestId of ['../unsafe', '', 'a'.repeat(101)]) expect(SaveTemplateSchema.safeParse({ ...operation, content: 'ok', requestId }).success).toBe(false);
  expect(SaveTemplateSchema.safeParse({ ...operation, content: 'ok', expectedBlobs: { template: 'a'.repeat(41), metadata: null } }).success).toBe(false);
});
