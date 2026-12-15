import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { StageId } from '../core/schemas.js';
import type { LocalDraftState } from './models.js';

export const RevisionReviewCommentSchema = z.object({
  id: z.string().trim().min(1),
  type: z.enum(['inline', 'summary']),
  comment: z.string().trim().min(1),
  selectedText: z.string().optional(),
  contextSnippet: z.string().optional(),
});
export type RevisionReviewComment = z.infer<typeof RevisionReviewCommentSchema>;
export interface RevisionCommentResult { commentId: string; result: string }
export interface HistoricalReviewComment {
  id: string; type: 'inline' | 'summary' | 'legacy'; comment: string;
  selectedText?: string; contextSnippet?: string;
  submittedRevision: number; at: string; result?: string; resultRevision?: number;
}

function legacyCommentId(entry: { stageId: StageId; revision: number; at: string; comment: string }): string {
  return 'legacy-' + createHash('sha256').update(JSON.stringify([entry.stageId, entry.revision, entry.at, entry.comment])).digest('hex');
}

/** Read-only projection of this stage's unarchived Revise feedback. */
export function revisionHistory(draft: LocalDraftState | null | undefined, stageId: StageId, revision: number): HistoricalReviewComment[] {
  const saved = draft?.commentResults?.[stageId];
  return (draft?.comments ?? []).filter(entry => entry.stageId === stageId && entry.verdict === 'revise' && entry.revision <= revision).flatMap(entry => {
    const items = entry.items?.length ? entry.items : [{
      id: legacyCommentId(entry),
      type: 'legacy' as const, comment: entry.comment,
    }];
    return items.map(item => {
      const result = saved && saved.revision <= revision ? saved.results.find(value => value.commentId === item.id)?.result : undefined;
      return { ...item, submittedRevision: entry.revision, at: entry.at,
        ...(result ? { result, resultRevision: saved!.revision } : {}) };
    });
  });
}

/** Invalid, duplicate and unknown answers must never block a valid artifact or mislabel feedback. */
export function normalizeCommentResults(value: unknown, knownIds?: ReadonlySet<string>): RevisionCommentResult[] {
  if (!Array.isArray(value)) return [];
  const counts = new Map<string, number>();
  for (const item of value) if (item && typeof item.commentId === 'string') {
    const id = item.commentId.trim(); counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return value.flatMap(item => {
    if (!item || typeof item.commentId !== 'string' || typeof item.result !== 'string') return [];
    const commentId = item.commentId.trim(); const result = item.result.trim();
    return commentId && result && counts.get(commentId) === 1 && (!knownIds || knownIds.has(commentId)) ? [{ commentId, result }] : [];
  });
}

export function validateReviewComments(value: unknown, draft: LocalDraftState | null | undefined): RevisionReviewComment[] | undefined {
  if (value === undefined) return undefined;
  const items = z.array(RevisionReviewCommentSchema).min(1).parse(value);
  const ids = new Set((draft?.comments ?? []).flatMap(entry => entry.items?.length ? entry.items.map(item => item.id) : entry.verdict === 'revise' ? [legacyCommentId(entry)] : []));
  for (const item of items) {
    if (ids.has(item.id)) throw new Error('Duplicate or reused review comment ID');
    ids.add(item.id);
  }
  return items;
}
