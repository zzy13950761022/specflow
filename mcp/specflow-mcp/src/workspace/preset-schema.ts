import { z } from "zod";
import { normalizeGitUrl } from "./paths.js";
import { repositoryName, validRepositoryUrl } from './repository-url.js';

const RepositoryUrlSchema = z.string().trim().min(1).refine(validRepositoryUrl, 'Invalid Git repository URL');
export const RepositoryPresetSchema = z.object({ name: z.string().trim().min(1).max(100).refine(v => !/[\r\n\x00]/.test(v), "Name must be a single line"), url: RepositoryUrlSchema }).strict();
export const RepositoryPresetsSchema = z.object({ schemaVersion: z.literal(1), repositories: z.array(RepositoryPresetSchema).max(100) }).strict().superRefine((value, context) => {
    const identities = value.repositories.map(repo => normalizeGitUrl(repo.url));
    if (new Set(identities).size !== identities.length) context.addIssue({ code: z.ZodIssueCode.custom, message: "Duplicate repository identity" });
});
export const PresetRequestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const requestFields = { expectedBlob: z.string().regex(/^[0-9a-f]{40,64}$/).nullable(), requestId: PresetRequestIdSchema };
const BatchPresetRepoSchema = z.object({ urls: z.array(RepositoryUrlSchema).min(1).max(100), ...requestFields }).strict().superRefine((value, context) => {
    if (new Set(value.urls.map(normalizeGitUrl)).size !== value.urls.length) context.addIssue({ code: z.ZodIssueCode.custom, message: 'Duplicate repository identity in batch' });
});
export const AddPresetRepoSchema = z.union([BatchPresetRepoSchema, RepositoryPresetSchema.extend(requestFields).strict()]);
export type AddPresetRepo = z.infer<typeof AddPresetRepoSchema>;
export const RemovePresetRepoSchema = z.object({ repoId: z.string().regex(/^repo-[a-f0-9]{20}$/), ...requestFields }).strict();
export type RemovePresetRepo = z.infer<typeof RemovePresetRepoSchema>;
export const presetAdditions = (input: AddPresetRepo) => 'urls' in input ? input.urls.map(url => ({ name: repositoryName(url), url })) : [{ name: input.name, url: input.url }];
