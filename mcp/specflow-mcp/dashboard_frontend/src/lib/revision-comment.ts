import type { InlineAnnotation } from '../types';
import type { RevisionReviewComment } from '../../../src/workspace/revision-comments';

/** Structured metadata accompanies the existing combined prompt for stage Revise only. */
export function buildReviewComments(annotations: InlineAnnotation[], summary: string, createId: () => string = () => crypto.randomUUID()): RevisionReviewComment[] {
  return [
    ...annotations.map(item => ({ id: item.id, type: 'inline' as const, selectedText: item.selectedText,
      contextSnippet: item.contextSnippet, comment: item.comment.trim() })),
    ...(summary.trim() ? [{ id: createId(), type: 'summary' as const, comment: summary.trim() }] : []),
  ];
}

/** Keep the review format used by the original GateActions revision flow. */
export function buildRevisionComment(annotations: InlineAnnotation[], summary: string): string {
  const parts: string[] = [];
  if (annotations.length) {
    parts.push('[Inline annotations]');
    annotations.forEach((annotation, index) => {
      parts.push((index + 1) + '. "' + annotation.selectedText + '" → ' + annotation.comment);
      if (annotation.contextSnippet) parts.push('   [in: "' + annotation.contextSnippet + '"]');
    });
  }
  if (summary.trim()) parts.push(annotations.length ? '\nSummary: ' + summary.trim() : summary.trim());
  return parts.join('\n');
}
