import type { AgentProfile, AgentLanguage } from '../core/agent-profile.js';
import type { TemplateSnapshot } from './template-schema.js';
import type { ExecutionProgress } from './progress.js';
import type { RevisionReviewComment, RevisionCommentResult } from './revision-comments.js';

import type { JiraCommentPlan } from './jira-comments.js';
import { z } from "zod";
import { StageSchema, StageIdSchema, type Stage, type StageId } from "../core/schemas.js";
export const SHARED_STAGES = ["spec", "requirements"] as const;
export const DEV_STAGES = ["design", "develop", "test", "build", "deploy", "ops"] as const;
export const E2E_STAGES = ["e2e_design"] as const;
export const FLOW_STAGES = { shared: SHARED_STAGES, dev: DEV_STAGES, e2e: E2E_STAGES } as const;
export type FlowTarget = {
    specId: string;
    scope: "shared";
    repoId?: never;
} | {
    specId: string;
    scope: "dev";
    repoId: string;
} | {
    specId: string;
    scope: "e2e";
    repoId?: never;
};
export const SpecMetadataSchema = z.object({ schemaVersion: z.literal(1), specId: z.string(), ticketId: z.string(), title: z.string(), description: z.string().optional(), workflowKind: z.enum(["standard", "bugfix", "documentation"]).default("standard"), createdAt: z.string(), updatedAt: z.string() });
export type SpecMetadata = z.infer<typeof SpecMetadataSchema>;
export const ApprovalRecordSchema = z.object({ eventId: z.string(), stageId: z.string(), revision: z.number().int(), at: z.string(), actor: z.enum(["human", "policy"]).default("human"), sharedVersion: z.string().optional(), codeFingerprint: z.string().optional() });
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;
const FlowObjectSchema = z.object({ schemaVersion: z.literal(1).default(1), specId: z.string(), scope: z.enum(["shared", "dev", "e2e"]), repoId: z.string().optional(), sharedVersion: z.string().optional(), revision: z.number().int().nonnegative().default(0), currentStageId: StageIdSchema, stages: z.array(StageSchema), approvals: z.array(ApprovalRecordSchema).default([]), acceptanceCriteria: z.array(z.object({ id: z.string(), given: z.string(), when: z.string(), then: z.string() })).default([]), codingReferences: z.array(z.object({ repoId: z.string(), commit: z.string() })).default([]) });
export const PublicWorkflowSchema = FlowObjectSchema.superRefine((flow, ctx) => {
    const ids = FLOW_STAGES[flow.scope];
    if (flow.stages.length !== ids.length || !ids.every(id => flow.stages.some(s => s.id === id)))
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid scoped stage set" });
    if (!ids.some(id => id === flow.currentStageId))
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Active stage outside scope" });
    if (flow.scope === "dev" && !flow.repoId)
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Dev requires repoId" });
    if (flow.scope !== "dev" && flow.repoId !== undefined)
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Only Dev can include repoId" });
});
export type PublicWorkflow = z.infer<typeof PublicWorkflowSchema>;
/** A directed revision references the existing local history; it never copies prose. */
export interface StageRevisionReference {
    stageId: StageId;
    sourceRevision: number;
    targetRevision: number;
    snapshotPath: string;
}
export interface LocalDraftState {
    commentResults?: Partial<Record<StageId, { revision: number; results: RevisionCommentResult[] }>>;
    revisionContext?: StageRevisionReference;
    businessContextReuse?: import('../business-context/service.js').BusinessContextReuse;
    workflowChanges?: Partial<Pick<PublicWorkflow, "acceptanceCriteria" | "codingReferences" | "sharedVersion">>;
    historyRefs?: string[];
    deletedArtifacts?: string[];
    version?: string;
    revision: number;
    currentStageId: StageId;
    baseCommit: string;
    baseBlobs: Record<string, string>;
    changedStages: Partial<Record<StageId, Partial<Stage>>>;
    sharedVersion?: string;
    artifactRefs?: string[];
    comments?: Array<{
        stageId: StageId;
        revision: number;
        verdict: "revise" | "reject";
        comment: string;
        at: string;
        items?: RevisionReviewComment[];
    }>;
    conflict?: string;
    updatedAt?: string;
}
export interface AgentRuntime {
    businessContext?: { state: 'pending' | 'ready'; pinned: import('../business-context/service.js').PinnedBusinessContext; snapshotHash?: string };
    templateSnapshot?: TemplateSnapshot;
    runLanguage?: AgentLanguage;
    progress?: ExecutionProgress;
    startedAt?: string;
    finishedAt?: string;
    cwd?: string;
    status: "idle" | "running" | "interrupted" | "failed" | "completed";
    runId?: string;
    pid?: number;
    runnerPid?: number;
    claims?: Record<string, string>;
    activeCheck?: {
        runId: string;
        pid: number;
        revision: number;
    };
    error?: string;
    [key: string]: unknown;
}
export interface ApprovalIntent {
    jiraMilestoneTracking?: boolean;
    jiraCommentPlan?: JiraCommentPlan;
    originalFiles?: Record<string, string | null>;
    publicationProfile?: AgentProfile;
    publication?: { status: "pending" | "ready" };
    workflowBaseHash?: string;
    frozenDraft?: LocalDraftState;
    eventId: string;
    target: FlowTarget;
    revision: number;
    stageId: StageId;
    baseCommit: string;
    baseBlobs: Record<string, string>;
    sharedVersion?: string;
    files: Record<string, string | null>;
    status: "prepared" | "committed" | "failed" | "complete";
    commit?: string;
    error?: string;
    createdAt: string;
    completedAt?: string;
}
export function serializePublicWorkflow(input: unknown): PublicWorkflow {
    const source = input as PublicWorkflow;
    const stages = (source.stages ?? []).map(raw => {
        const sanitized = { ...raw, activeCheck: undefined, artifactHistory: undefined, subtasks: raw.subtasks?.map(t => ({ ...t, claimId: undefined, review: t.review?.status === "approved" ? t.review : undefined, reviewHistory: t.reviewHistory?.filter(r => r.status === "approved") })) };
        const s = StageSchema.parse(sanitized);
        const approved = s.gate.status === "approved";
        const { activeCheck, artifactHistory, subtasks, evidence, ...rest } = s;
        return { ...rest, aiStatus: approved ? "done" as const : "not_started" as const, gate: approved ? s.gate : { status: "not_ready" as const }, subtasks: subtasks?.map(task => {
                const { claimId, status, review, reviewHistory, ...publicTask } = task;
                return { ...publicTask, completed: task.completed && review?.status === "approved", status: task.completed && review?.status === "approved" ? "done" as const : "pending" as const, review: review?.status === "approved" ? review : undefined, reviewHistory: reviewHistory?.filter(r => r.status === "approved") };
            }), evidence: evidence ? { ...evidence, outputPath: "" } : undefined };
    });
    return FlowObjectSchema.parse({ ...source, stages });
}
export function createWorkflow(target: FlowTarget, sharedVersion?: string): PublicWorkflow {
    const ids = FLOW_STAGES[target.scope];
    return PublicWorkflowSchema.parse({ ...target, sharedVersion, currentStageId: ids[0], stages: ids.map(id => ({ id, revision: 0, aiStatus: "not_started", aiCapability: "auto", gate: { status: "not_ready" } })) });
}
export function overlayDraft(workflow: PublicWorkflow, draft: LocalDraftState | null): PublicWorkflow {
    if (!draft)
        return workflow;
    return { ...workflow, ...draft.workflowChanges, revision: draft.revision, currentStageId: draft.currentStageId, stages: workflow.stages.map(stage => ({ ...stage, ...draft.changedStages[stage.id] })) };
}
