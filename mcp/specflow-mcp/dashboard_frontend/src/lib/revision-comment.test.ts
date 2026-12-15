import { expect, it } from 'vitest';
import { buildRevisionComment, buildReviewComments } from './revision-comment';

it('preserves selected text, notes and surrounding context in the historical review format', () => {
  expect(buildRevisionComment([{ id: '1', selectedText: 'ACTIVE', comment: 'Use both states', contextSnippet: 'Status: 【ACTIVE】' }], ' Keep the contract ')).toBe('[Inline annotations]\n1. "ACTIVE" → Use both states\n   [in: "Status: 【ACTIVE】"]\n\nSummary: Keep the contract');
});

it('allows paragraph comments without an overall summary', () => {
  expect(buildRevisionComment([{ id: '1', selectedText: 'A paragraph', comment: 'Clarify this' }], '')).toBe('[Inline annotations]\n1. "A paragraph" → Clarify this');
});

it('keeps summary-only revisions compatible and empty feedback empty', () => {
  expect(buildRevisionComment([], ' Explain the response ')).toBe('Explain the response');
  expect(buildRevisionComment([], ' ')).toBe('');
});
it('preserves inline IDs and creates a separate summary item without retaining rendered text offsets', () => {
  expect(buildReviewComments([{ id: 'quote-id', selectedText: 'BO', comment: ' Remove BO ', contextSnippet: '6.2 BO' }], ' Keep the API ', () => 'summary-id')).toEqual([
    { id: 'quote-id', type: 'inline', selectedText: 'BO', comment: 'Remove BO', contextSnippet: '6.2 BO' },
    { id: 'summary-id', type: 'summary', comment: 'Keep the API' },
  ]);
  expect(buildReviewComments([], ' ')).toEqual([]);
});
