import { mkdir, readFile, rm, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import { StageSchema, SpecFileSchema } from "../core/schemas.js";
import type { StageRevisionReference } from "./models.js";
import { SpecMetadataSchema, PublicWorkflowSchema, createWorkflow, overlayDraft, serializePublicWorkflow, type FlowTarget, type SpecMetadata, type PublicWorkflow, type LocalDraftState, type AgentRuntime, type ApprovalIntent } from "./models.js";
import { normalizeRootDir, safeId, containedPath, safeRelative } from "./paths.js";
import { atomicWrite, writeJson, readJson, directories, walkFiles } from "./io.js";
import { templateSource } from './template-schema.js';
export class WorkspaceStore {
    readonly checkout: string;
    readonly rootDir: string;
    readonly contentRoot: string;
    constructor(checkout: string, rootDir = ".") {
        this.checkout = resolve(checkout);
        this.rootDir = normalizeRootDir(rootDir);
        this.contentRoot = resolve(this.checkout, this.rootDir);
    }
    async initialize() {
        await mkdir(this.checkout, { recursive: true });
        await containedPath(this.checkout, this.rootDir);
        await mkdir(join(this.contentRoot, "specs"), { recursive: true });
        const prefix = this.rootDir === "." ? "" : this.rootDir + "/";
        const rules = ["/" + prefix + "specs/*/shared/localData/", "/" + prefix + "specs/*/dev/*/localData/", "/" + prefix + "specs/*/e2e/localData/"];
        let old = "";
        try {
            old = await readFile(join(this.checkout, ".gitignore"), "utf8");
        }
        catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "ENOENT")
                throw e;
        }
        const missing = rules.filter(r => !old.split(/\r?\n/).includes(r));
        if (missing.length)
            await atomicWrite(join(this.checkout, ".gitignore"), old + (old && !old.endsWith("\n") ? "\n" : "") + missing.join("\n") + "\n");
    }
    specPath(specId: string) {
        return join(this.contentRoot, "specs", safeId(specId));
    }
    flowRelativePath(target: FlowTarget) {
        const prefix = this.rootDir === "." ? "" : this.rootDir + "/";
        return prefix + "specs/" + safeId(target.specId) + "/" + (target.scope === "dev" ? "dev/" + safeId(target.repoId) : target.scope);
    }
    flowPath(target: FlowTarget) {
        return resolve(this.checkout, this.flowRelativePath(target));
    }
    localPath(target: FlowTarget, name = "") {
        return join(this.flowPath(target), "localData", safeRelative(name || "."));
    }
    async createSpec(input: {
        ticketId: string;
        title: string;
        description?: string;
        workflowKind?: SpecMetadata["workflowKind"];
        specId?: string;
    }) {
        safeId(input.ticketId);
        const now = new Date().toISOString();
        const spec = SpecMetadataSchema.parse({ schemaVersion: 1, ...input, specId: input.specId ?? input.ticketId + "--" + randomUUID(), createdAt: now, updatedAt: now });
        await containedPath(this.checkout, this.flowRelativePath({ specId: spec.specId, scope: "shared" }));
        const existing = await readJson(join(this.specPath(spec.specId), "spec.json"), null);
        if (existing)
            throw new Error("specId already exists");
        await writeJson(join(this.specPath(spec.specId), "spec.json"), spec);
        await this.saveWorkflow({ specId: spec.specId, scope: "shared" }, createWorkflow({ specId: spec.specId, scope: "shared" }));
        await mkdir(join(this.flowPath({ specId: spec.specId, scope: "shared" }), "artifacts"), { recursive: true });
        return spec;
    }
    async createE2e(specId: string, sharedVersion: string) {
        await this.readSpec(specId);
        const target: FlowTarget = { specId, scope: "e2e" };
        await containedPath(this.checkout, this.flowRelativePath(target));
        if (await readJson(join(this.flowPath(target), "workflow.json"), null))
            throw new Error("E2E flow already exists");
        const flow = createWorkflow(target, sharedVersion);
        await this.saveWorkflow(target, flow);
        await mkdir(join(this.flowPath(target), "artifacts"), { recursive: true });
        return flow;
    }
    async createDev(specId: string, repoId: string, sharedVersion: string) {
        await this.readSpec(specId);
        const target: FlowTarget = { specId, scope: "dev", repoId };
        await containedPath(this.checkout, this.flowRelativePath(target));
        if (await readJson(join(this.flowPath(target), "workflow.json"), null))
            throw new Error("Dev flow already exists");
        const flow = createWorkflow(target, sharedVersion);
        await this.saveWorkflow(target, flow);
        for (const d of ["artifacts", "impl-logs", "reviews", "evidence"])
            await mkdir(join(this.flowPath(target), d), { recursive: true });
        return flow;
    }
    async readSpec(specId: string) {
        const raw = await readJson(join(this.specPath(specId), "spec.json"), null);
        if (!raw)
            throw new Error("Spec not found");
        return SpecMetadataSchema.parse(raw);
    }
    async saveMetadata(spec: SpecMetadata) {
        await writeJson(await containedPath(this.checkout, (this.rootDir === "." ? "" : this.rootDir + "/") + "specs/" + safeId(spec.specId) + "/spec.json"), SpecMetadataSchema.parse(spec));
    }
    async saveWorkflow(target: FlowTarget, flow: PublicWorkflow) {
        if (flow.specId !== target.specId || flow.scope !== target.scope || flow.repoId !== target.repoId)
            throw new Error("Flow identity mismatch");
        await writeJson(await containedPath(this.checkout, this.flowRelativePath(target) + "/workflow.json"), PublicWorkflowSchema.parse(serializePublicWorkflow(flow)));
    }
    async readFlow(target: FlowTarget) {
        const metadata = await this.readSpec(target.specId);
        const raw = await readJson(join(this.flowPath(target), "workflow.json"), null);
        if (!raw)
            throw new Error("Flow not found");
        const workflow = PublicWorkflowSchema.parse(raw);
        const draft = await readJson<LocalDraftState | null>(this.localPath(target, "draft-state.local.json"), null);
        const runtime = await readJson<AgentRuntime | null>(this.localPath(target, "runtime.local.json"), null);
        const remoteState = await readJson<{
            published: boolean;
            missing: boolean;
            lastSeenCommit?: string;
        } | null>(this.localPath(target, "remote-state.local.json"), null);
        return { metadata, workflow, draft, runtime, remoteState, effective: overlayDraft(workflow, draft) };
    }
    async saveDraft(target: FlowTarget, draft: LocalDraftState) {
        await writeJson(await containedPath(this.checkout, this.flowRelativePath(target) + "/localData/draft-state.local.json"), { ...draft, version: randomUUID(), updatedAt: new Date().toISOString() });
    }
    async clearDraft(target: FlowTarget) {
        await rm(this.localPath(target, "draft-state.local.json"), { force: true });
    }
    async saveRemoteState(target: FlowTarget, state: {
        published: boolean;
        missing: boolean;
        lastSeenCommit?: string;
    }) {
        await writeJson(await containedPath(this.checkout, this.flowRelativePath(target) + "/localData/remote-state.local.json"), state);
    }
    async saveRuntime(target: FlowTarget, runtime: AgentRuntime) {
        await writeJson(await containedPath(this.checkout, this.flowRelativePath(target) + "/localData/runtime.local.json"), runtime);
    }
    async recoverRuntime(target: FlowTarget) {
        const runtime = (await this.readFlow(target)).runtime;
        if (runtime?.status === "running") {
            let alive = false;
            if (runtime.pid)
                try {
                    process.kill(runtime.pid, 0);
                    alive = true;
                }
                catch (e) {
                    alive = (e as NodeJS.ErrnoException).code === "EPERM";
                }
            if (!alive) {
                runtime.status = "interrupted";
                runtime.error = "Agent process is no longer running";
                runtime.claims = {};
                delete runtime.activeCheck;
                await this.saveRuntime(target, runtime);
            }
        }
        return runtime;
    }
    async writeArtifact(target: FlowTarget, name: string, content: string | Buffer, bucket: "artifacts" | "impl-logs" | "reviews" | "evidence" = "artifacts") {
        const rel = safeRelative(name);
        if (rel === "." || rel.split("/").includes("localData"))
            throw new Error("Invalid artifact path");
        await atomicWrite(await containedPath(this.checkout, this.flowRelativePath(target) + "/" + bucket + "/" + rel), content);
        return bucket + "/" + rel;
    }
    async readArtifact(target: FlowTarget, name: string, bucket = "artifacts") {
        return readFile(await containedPath(this.checkout, this.flowRelativePath(target) + "/" + safeRelative(bucket) + "/" + safeRelative(name)), "utf8");
    }
    async saveLocalHistory(target: FlowTarget, stage: string, revision: number, snapshot: unknown) {
        const path = this.localPath(target, "history/" + safeId(stage) + "/" + revision + "/" + randomUUID() + ".json");
        await writeJson(path, snapshot);
        return path;
    }
    async readRevisionSnapshot(target: FlowTarget, reference: StageRevisionReference) {
        const prefix = "history/" + safeId(reference.stageId) + "/" + reference.sourceRevision + "/";
        const path = safeRelative(reference.snapshotPath);
        const filename = path.slice(prefix.length);
        if (!Number.isInteger(reference.sourceRevision) || reference.sourceRevision < 0 ||
            reference.targetRevision !== reference.sourceRevision + 1 || !path.startsWith(prefix) ||
            !/^[A-Za-z0-9-]+\.json$/.test(filename)) throw new Error("Invalid revision snapshot reference");
        const root = await containedPath(this.checkout, this.flowRelativePath(target) + "/localData");
        try {
            const snapshot = z.object({
                stage: StageSchema,
                content: z.string().refine(value => value.trim().length > 0),
                acceptanceCriteria: SpecFileSchema.shape.acceptanceCriteria,
                digest: z.string().regex(/^[a-f0-9]{64}$/),
            }).parse(JSON.parse(await readFile(await containedPath(root, path), "utf8")));
            if (snapshot.stage.id !== reference.stageId || snapshot.stage.revision !== reference.sourceRevision ||
                snapshot.stage.gate.status !== "pending_review") throw new Error("Revision snapshot stage/version mismatch");
            return snapshot;
        } catch (error) {
            // Do not include snapshot contents (or schema validation values) in public errors.
            throw new Error("Unable to read revision snapshot: missing, invalid or mismatched history", { cause: error });
        }
    }
    async writeCheckOutput(target: FlowTarget, stage: string, runId: string, content: string) {
        const path = this.localPath(target, "check-output/" + safeId(stage) + "/" + safeId(runId) + ".log");
        await atomicWrite(await containedPath(this.checkout, this.flowRelativePath(target) + "/localData/check-output/" + safeId(stage) + "/" + safeId(runId) + ".log"), content);
        return path;
    }
    async saveIntent(target: FlowTarget, intent: ApprovalIntent) {
        await writeJson(await containedPath(this.checkout, this.flowRelativePath(target) + "/localData/approval-intents/" + safeId(intent.eventId) + ".json"), intent);
    }
    async readIntent(target: FlowTarget, eventId: string) {
        return readJson<ApprovalIntent | null>(this.localPath(target, "approval-intents/" + safeId(eventId) + ".json"), null);
    }
    async listIntents(target: FlowTarget) {
        let files: string[];
        try {
            files = await readdir(this.localPath(target, "approval-intents"));
        }
        catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT")
                return [];
            throw e;
        }
        const result: ApprovalIntent[] = [];
        for (const file of files.filter(f => f.endsWith(".json"))) {
            const intent = await readJson<ApprovalIntent | null>(this.localPath(target, "approval-intents/" + file), null);
            if (intent)
                result.push(intent);
        }
        return result;
    }
    async listSpecs() {
        const result: SpecMetadata[] = [];
        for (const id of await directories(join(this.contentRoot, "specs"))) {
            const raw = await readJson(join(this.specPath(id), "spec.json"), null);
            if (raw)
                result.push(SpecMetadataSchema.parse(raw));
        }
        return result;
    }
    async listFlows() {
        const targets: FlowTarget[] = [];
        for (const spec of await this.listSpecs()) {
            targets.push({ specId: spec.specId, scope: "shared" });
            if (await readJson(join(this.specPath(spec.specId), "e2e/workflow.json"), null))
                targets.push({ specId: spec.specId, scope: "e2e" });
            for (const repoId of await directories(join(this.specPath(spec.specId), "dev")))
                targets.push({ specId: spec.specId, scope: "dev", repoId });
        }
        return targets;
    }
    async listByRepo(repoId: string) {
        return (await this.listFlows()).filter(t => t.scope === "dev" && t.repoId === repoId);
    }
    async pendingApprovals() {
        const result: ApprovalIntent[] = [];
        for (const target of await this.listFlows())
            result.push(...(await this.listIntents(target)).filter(i => i.status !== "complete"));
        return result;
    }
    async snapshotFiles(target: FlowTarget) {
        const result: Record<string, string | null> = {};
        for (const file of await walkFiles(this.flowPath(target))) {
            if (file === "workflow.json" || ["artifacts/", "impl-logs/", "reviews/", "evidence/"].some(prefix => file.startsWith(prefix)))
                result[this.flowRelativePath(target) + "/" + file] = (await readFile(await containedPath(this.checkout, this.flowRelativePath(target) + "/" + file))).toString("base64");
        }
        return result;
    }
    async sharedVersion(specId: string) {
        const target: FlowTarget = { specId, scope: "shared" };
        const files = await this.snapshotFiles(target);
        const flow = (await this.readFlow(target)).workflow;
        return createHash("sha256").update(JSON.stringify({ criteria: flow.acceptanceCriteria, requirements: files[this.flowRelativePath(target) + "/artifacts/requirements.md"] ?? "" })).digest("hex");
    }
    async readTemplate(stage: string, fallback: string) {
        safeId(stage);
        let content: string;
        try {
            content = await readFile(await containedPath(this.checkout, (this.rootDir === "." ? "" : this.rootDir + "/") + "prompt-templates/" + stage + ".md"), "utf8");
        }
        catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT")
                return { content: fallback, source: "blueprint-default" as const, metadata: null };
            throw e;
        }
        const metadata = await readJson<Record<string, unknown> | null>(join(this.contentRoot, "prompt-templates", stage + ".meta.json"), null);
        return { content, source: templateSource(content, metadata), metadata };
    }
}
