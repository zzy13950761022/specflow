import { z } from 'zod';
import { StageIdSchema } from '../core/schemas.js';
import { parseDocumentSource, sourceIdFor } from './source.js';

export const HashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().min(1);
export const FlowTargetSchema = z.discriminatedUnion('scope', [
  z.object({ specId: id, scope: z.literal('shared') }).strict(),
  z.object({ specId: id, scope: z.literal('e2e') }).strict(),
  z.object({ specId: id, scope: z.literal('dev'), repoId: id }).strict(),
]);
const reason = z.string().trim().min(1).max(2000);
const SafeLinkShape = z.object({ title: z.string().trim().min(1).max(500), url: z.string().url().max(2048) }).strict();
const SafeLink = SafeLinkShape.superRefine((value, ctx) => {
  try { parseDocumentSource(value.title, value.url, null); }
  catch { ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Document link must use HTTPS without embedded credentials.' }); }
});
const LegacyReferenceEntrySchema = z.object({ key: z.string().min(1).max(512), title: z.string().trim().min(1).max(500), url: z.string().url().max(2048),
  originStageId: StageIdSchema, mode: z.enum(['supplemented', 'inherited']) }).strict()
  .superRefine((value, ctx) => {
    try { parseDocumentSource(value.title, value.url, null); }
    catch { ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Document link must use HTTPS without embedded credentials.' }); }
  });
const LegacyExcerptSchema = z.object({ key: z.string().min(1).max(512), markdown: z.string().min(1), contentHash: HashSchema,
  versionId: z.string().min(1).max(200), language: z.string().min(1).max(40), deliverableId: z.number().int().nonnegative(),
  buildNo: z.number().int().nonnegative(), verifiedAt: z.string().datetime() }).strict();
const AuthoritySchema = z.object({ runId: z.string().uuid(), stageId: StageIdSchema, revision: z.number().int().nonnegative(), phase: z.enum(['artifact', 'plan', 'implementation', 'reports']) }).strict();
const InputModeSchema = z.enum(['supplement', 'inherit', 'none']);
const InheritanceSchema = z.enum(['local-snapshot', 'approved-prose', 'none']);
export const ReferenceSnapshotV1Schema = z.object({
  schemaVersion: z.literal(1), policyVersion: z.literal('plugin-stages-v1'), profileId: z.string().nullable(), target: FlowTargetSchema,
  authority: AuthoritySchema, inputMode: InputModeSchema, inheritance: InheritanceSchema,
  references: z.array(LegacyReferenceEntrySchema).max(30), excerpts: z.array(LegacyExcerptSchema).max(200), parentSnapshotHashes: z.array(HashSchema),
}).strict();
export const ReferenceSnapshotV2Schema = ReferenceSnapshotV1Schema.extend({
  schemaVersion: z.literal(2), policyVersion: z.literal('plugin-stages-v2'),
  selection: z.object({ methodVersion: z.literal('agent-selector-v1'), agentProfileId: z.string().min(1), inputDigest: HashSchema,
    documents: z.array(z.object({ key: z.string(), reason, focus: z.array(z.string()).max(8) }).strict()),
    fragments: z.array(z.object({ documentKey: z.string(), fragmentId: z.string(), reason }).strict()),
    links: z.array(z.object({ key: z.string(), reason }).strict()), noMaterialReason: reason.nullable() }).strict(),
}).strict();
export const ReferenceEntrySchema = LegacyReferenceEntrySchema;
export const VerifiedExcerptSchema = LegacyExcerptSchema;

const SourceIdentityShape = z.object({ sourceId: HashSchema, documentId: z.string().min(1).max(512).nullable(), source: z.literal('documentation'),
  title: z.string().trim().min(1).max(500), url: z.string().url().max(2048), provider: z.string().min(1).max(128), version: z.string().max(200).nullable() }).strict();
const validateIdentity = (value: z.infer<typeof SourceIdentityShape>, ctx: z.RefinementCtx) => {
  if (value.sourceId !== sourceIdFor(value.url)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Documentation source identity mismatch' });
  try {
    const parsed = parseDocumentSource(value.title, value.url, value.documentId, undefined, value.provider, value.version);
    if (parsed.sourceId !== value.sourceId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Documentation URL identity mismatch' });
  } catch { ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Documentation URL must use HTTPS without embedded credentials.' }); }
};
const SourceIdentitySchema = SourceIdentityShape.superRefine(validateIdentity);
const CatalogSourceSchema = SourceIdentityShape.extend({ documentId: z.string().min(1).max(512) }).strict().superRefine(validateIdentity);
export const CatalogEntrySchema = z.object({ source: CatalogSourceSchema, queryIndex: z.number().int().min(0).max(2), rank: z.number().int().min(1).max(100) }).strict();
export const SearchConceptSchema = z.object({ text: z.string().trim().min(3).max(80), reason }).strict();
export const SearchConceptSelectionSchema = z.object({ concepts: z.array(SearchConceptSchema).max(3), noMaterialReason: reason.nullable() }).strict()
  .refine(value => value.concepts.length ? value.noMaterialReason === null : value.noMaterialReason !== null, 'Empty selection requires a reason');
export const DynamicDocumentChoiceSchema = z.object({ documentId: z.string().min(1).max(512), reason, focus: z.array(z.string().trim().min(1).max(200)).max(8) }).strict();
export const DynamicFragmentChoiceSchema = z.object({ sourceId: HashSchema, fragmentId: z.string().min(1).max(200), reason }).strict();
export const DynamicLinkChoiceSchema = z.object({ sourceId: HashSchema, reason }).strict();
export const DynamicDocumentSelectionSchema = z.object({ documents: z.array(DynamicDocumentChoiceSchema).max(6), noMaterialReason: reason.nullable() }).strict()
  .refine(value => value.documents.length ? value.noMaterialReason === null : value.noMaterialReason !== null, 'Empty selection requires a reason')
  .refine(value => new Set(value.documents.map(item => item.documentId)).size === value.documents.length, 'Duplicate document selection');
export const DynamicFragmentSelectionSchema = z.object({ fragments: z.array(DynamicFragmentChoiceSchema).max(200), links: z.array(DynamicLinkChoiceSchema).max(30), noMaterialReason: reason.nullable() }).strict()
  .refine(value => value.fragments.length || value.links.length ? value.noMaterialReason === null : value.noMaterialReason !== null, 'Empty selection requires a reason')
  .refine(value => new Set(value.fragments.map(item => item.sourceId + ':' + item.fragmentId)).size === value.fragments.length && new Set(value.links.map(item => item.sourceId)).size === value.links.length, 'Duplicate fragment or link selection');
export const DynamicReferenceEntrySchema = z.object({ source: SourceIdentitySchema, originStageId: StageIdSchema, mode: z.enum(['supplemented', 'inherited']) }).strict();
export const DynamicExcerptSchema = z.object({ source: SourceIdentitySchema, markdown: z.string().min(1), contentHash: HashSchema, contentLength: z.number().int().positive().nullable(), verifiedAt: z.string().datetime() }).strict();
export const FetchedDocumentRecordSchema = z.object({ source: CatalogSourceSchema, contentHash: HashSchema, contentLength: z.number().int().positive(), verifiedAt: z.string().datetime() }).strict();
const ReferenceSnapshotV3Base = z.object({
  schemaVersion: z.literal(3), policyVersion: z.literal('generic-documents-v1'), target: FlowTargetSchema, authority: AuthoritySchema,
  inputMode: InputModeSchema, inheritance: InheritanceSchema, references: z.array(DynamicReferenceEntrySchema).max(30),
  excerpts: z.array(DynamicExcerptSchema).max(200), parentSnapshotHashes: z.array(HashSchema),
  selection: z.object({ methodVersion: z.literal('agent-mcp-search-v1'), agentProfileId: z.string().min(1), preparedRunId: z.string().uuid().optional(),
    profileDigest: HashSchema, inputDigest: HashSchema, concepts: z.array(SearchConceptSchema).max(3),
    search: z.object({ provider: z.string().min(1).max(128), searchTool: z.string().max(128), readTool: z.string().max(128),
      allowedOrigins: z.array(z.string().url()).max(50), k: z.number().int().min(1).max(100) }).strict(),
    catalog: z.array(CatalogEntrySchema).max(30), documents: z.array(DynamicDocumentChoiceSchema).max(6), fetched: z.array(FetchedDocumentRecordSchema).max(6),
    fragments: z.array(DynamicFragmentChoiceSchema).max(200), links: z.array(DynamicLinkChoiceSchema).max(30), noMaterialReason: reason.nullable(),
  }).strict(),
}).strict();
export const ReferenceSnapshotV3Schema = ReferenceSnapshotV3Base.superRefine((value, ctx) => {
  const ids = new Set(value.selection.catalog.map(item => item.source.documentId));
  if (value.selection.documents.some(item => !ids.has(item.documentId))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Selected document is outside the configured catalog' });
  if (new Set(value.selection.catalog.map(item => item.source.sourceId)).size !== value.selection.catalog.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Duplicate catalog source' });
  if (new Set(value.references.map(item => item.source.sourceId)).size !== value.references.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Duplicate reference source' });
  const selected = new Set(value.selection.documents.map(item => item.documentId));
  if (value.selection.fetched.some(item => !selected.has(item.source.documentId))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Fetched source was not selected' });
  const refs = new Set(value.references.map(item => item.source.sourceId));
  if (value.selection.links.some(item => !refs.has(item.sourceId))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Selected link is not in the approved references' });
  if (value.references.length === 0 && value.selection.noMaterialReason === null) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Empty snapshot requires a reason' });
  if (value.references.length > 0 && value.selection.noMaterialReason !== null) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Nonempty snapshot cannot have noMaterialReason' });
});
export const ReferenceSnapshotSchema = z.union([ReferenceSnapshotV1Schema, ReferenceSnapshotV2Schema, ReferenceSnapshotV3Schema]);
export type DynamicDocumentChoice = z.infer<typeof DynamicDocumentChoiceSchema>;
export type DynamicDocumentSelection = z.infer<typeof DynamicDocumentSelectionSchema>;
export type DynamicFragmentSelection = z.infer<typeof DynamicFragmentSelectionSchema>;
export type DynamicReferenceEntry = z.infer<typeof DynamicReferenceEntrySchema>;
export type DynamicExcerpt = z.infer<typeof DynamicExcerptSchema>;
export type ReferenceSnapshotV3 = z.infer<typeof ReferenceSnapshotV3Schema>;
export type ReferenceSnapshot = z.infer<typeof ReferenceSnapshotSchema>;
