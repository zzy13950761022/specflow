import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { StageId } from '../core/schemas.js';
export const TEMPLATE_VARIABLES = ['ticketId', 'title', 'upstreamArtifact', 'testCommand', 'buildCommand', 'testFramework'] as const;
export type TemplateSource = 'repo-curated' | 'repo-draft' | 'blueprint-default';
const placeholders = /\\?\{\{([^{}]+)\}\}/g;
export function renderTemplate(content: string, variables: Partial<Record<typeof TEMPLATE_VARIABLES[number], string>>) {
  return content.replace(placeholders, (match, name: string) => match.startsWith('\\') ? match.slice(1) : variables[name as keyof typeof variables] ?? match);
}
export const contentHash = (content: string) => createHash('sha256').update(content).digest('hex');
export const templateDigest = (content: string, source: TemplateSource) => contentHash(JSON.stringify({ content, source }));
export function templateSource(content: string, metadata: Record<string, unknown> | null): TemplateSource {
  const curated = metadata?.curated === true || metadata?.status === 'curated';
  return curated && (metadata?.curatedHash === undefined || metadata.curatedHash === contentHash(content)) ? 'repo-curated' : 'repo-draft';
}
export const TemplateRequestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
export const TemplateOperationSchema = z.object({
  requestId: TemplateRequestIdSchema,
  templateDigest: z.string().regex(/^[a-f0-9]{64}$/),
  expectedBlobs: z.object({ template: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).nullable(), metadata: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).nullable() }).strict(),
}).strict();
export const SaveTemplateSchema = TemplateOperationSchema.extend({ content: z.string().refine(value => value.trim().length > 0 && Buffer.byteLength(value, 'utf8') <= 128 * 1024, 'Template must be nonempty and at most 128 KiB').refine(value => Array.from(value.matchAll(placeholders)).every(match => match[0].startsWith('\\') || TEMPLATE_VARIABLES.includes(match[1] as typeof TEMPLATE_VARIABLES[number])), 'Unknown template variable') });
export type TemplateOperation = z.infer<typeof TemplateOperationSchema>;
export type SaveTemplateInput = z.infer<typeof SaveTemplateSchema>;
export type SaveTemplate = SaveTemplateInput;
export type ResetTemplate = TemplateOperation;
export interface TemplateSnapshot { remoteId: string; stageId: StageId; content: string; source: TemplateSource; commit: string | null; digest: string }
export interface TemplatePublication { status: 'prepared' | 'committed' | 'published' | 'applied' | 'conflict'; commit: string | null; requestId: string }
export interface TemplateView extends TemplateSnapshot { metadata: Record<string, unknown> | null; path: string; expectedBlobs: TemplateOperation['expectedBlobs']; templateDigest: string; pendingRequestId?: string; publication?: TemplatePublication }
export interface TemplateResult { template: TemplateView; requestId: string; publication: TemplatePublication }
export class TemplateError extends Error {
  constructor(message: string, readonly statusCode: 400 | 404 | 409 | 503, readonly requestId?: string, readonly publication?: TemplatePublication) { super(message); this.name = 'TemplateError'; }
}
