import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID, createHash } from "node:crypto";
import { WorkspaceStore } from "./store.js";
import { WorkspaceLocks } from "./locks.js";
import { runGit, runGitBuffer } from "./git-command.js";
import { commitWorkspaceTree } from "./git-commit.js";
import { atomicWrite, readJson, writeJson } from "./io.js";
import { containedPath, safeRelative, workspaceHome } from "./paths.js";
import { serializePublicWorkflow, PublicWorkflowSchema, type FlowTarget, type ApprovalIntent, type LocalDraftState, type PublicWorkflow } from "./models.js";
import type { AgentProfile } from '../core/agent-profile.js';
import type { Stage, StageId } from "../core/schemas.js";
import type { JiraCommentPlan } from './jira-comments.js';
export interface GitWorkspaceOptions {
    preparePublication?: (intent: ApprovalIntent) => Promise<Record<string, string | null>>;
    remote?: string;
    branch?: string;
    home?: string;
}
export interface ApprovalRequest {
    jiraMilestoneTracking?: boolean;
    jiraCommentPlan?: JiraCommentPlan;
    publicationProfile?: AgentProfile;
    revision: number;
    stageId: StageId;
    workflow: PublicWorkflow;
    eventId?: string;
    sharedVersion?: string;
    codeFingerprint?: string;
    approvedFiles?: string[];
    frozenFiles?: Record<string, string>;
    validateEvidence?: () => Promise<void>;
}
export interface SyncResult {
    status: "synced" | "failed";
    commit?: string;
    conflicts: string[];
    missing: string[];
    error?: string;
}
export class GitWorkspace {
    readonly locks: WorkspaceLocks;
    readonly remote?: string;
    readonly branch: string;
    private readonly preparePublication?: GitWorkspaceOptions["preparePublication"];
    constructor(readonly store: WorkspaceStore, options: GitWorkspaceOptions = {}) {
        this.preparePublication = options.preparePublication;
        this.remote = options.remote;
        this.branch = options.branch ?? "main";
        this.locks = new WorkspaceLocks(options.home ?? workspaceHome());
    }
    git(args: string[], options: {
        env?: NodeJS.ProcessEnv;
        input?: string | Buffer;
    } = {}) {
        return runGit(this.store.checkout, args, options);
    }
    async initializeLocal() {
        await this.store.initialize();
        try {
            await this.git(["rev-parse", "--git-dir"]);
        }
        catch {
            await this.git(["init", "--initial-branch=" + this.branch]);
        }
    }
    async head() {
        try {
            return (await this.git(["rev-parse", "HEAD"])).trim();
        }
        catch {
            return "";
        }
    }
    async fetch() {
        if (!this.remote)
            return this.head();
        await this.git(["fetch", this.remote, this.branch]);
        const remoteHead = (await this.git(["rev-parse", "FETCH_HEAD"])).trim();
        const localHead = await this.head();
        if (localHead && localHead !== remoteHead)
            try {
                await this.git(["merge-base", "--is-ancestor", localHead, remoteHead]);
            }
            catch {
                throw new Error("Checkout has divergent local commits; resolve with native Git before syncing");
            }
        return remoteHead;
    }
    async blobs(commit: string, prefix: string): Promise<Record<string, string>> {
        if (!commit)
            return {};
        const output = await this.git(["ls-tree", "-r", "-z", commit, ...(prefix ? ["--", prefix] : [])]);
        const result: Record<string, string> = {};
        for (const record of output.split(String.fromCharCode(0)).filter(Boolean)) {
            const tab = record.indexOf("\t");
            const [mode, type, hash] = record.slice(0, tab).split(" ");
            const path = record.slice(tab + 1);
            if (path.split("/").includes("localData"))
                throw new Error("Remote contains forbidden localData");
            if (type !== "blob" || mode === "120000")
                throw new Error("Unsupported public Git entry");
            result[path] = hash;
        }
        return result;
    }
    async beginDraft(target: FlowTarget, revision: number, stageId: StageId): Promise<LocalDraftState> {
        return this.locks.withLock("checkout", this.store.checkout, "begin-draft", async () => {
            const flow = await this.store.readFlow(target);
            if (!flow.workflow.stages.some(s => s.id === stageId))
                throw new Error("Stage outside flow scope");
            if (flow.draft)
                return flow.draft;
            const commit = await this.head();
            const draft: LocalDraftState = { revision, currentStageId: stageId, baseCommit: commit, baseBlobs: await this.blobs(commit, this.store.flowRelativePath(target)), changedStages: {}, sharedVersion: flow.workflow.sharedVersion };
            await this.store.saveDraft(target, draft);
            return draft;
        });
    }
    async readRemoteWorkflow(target: FlowTarget, commit: string) {
        try {
            return PublicWorkflowSchema.parse(JSON.parse(await this.git(["show", commit + ":" + this.store.flowRelativePath(target) + "/workflow.json"])));
        }
        catch {
            return null;
        }
    }
    async checkConflict(target: FlowTarget, draft: Pick<LocalDraftState, "baseBlobs" | "sharedVersion">, remoteHead: string) {
        const remoteBlobs = await this.blobs(remoteHead, this.store.flowRelativePath(target));
        if (JSON.stringify(Object.entries(remoteBlobs).sort()) !== JSON.stringify(Object.entries(draft.baseBlobs).sort()))
            throw new Error("Target flow conflict: remote changed since draft began");
        if (target.scope !== "shared" && draft.sharedVersion) {
            const shared = await this.readRemoteWorkflow({ specId: target.specId, scope: "shared" }, remoteHead);
            if (!shared?.sharedVersion || shared.sharedVersion !== draft.sharedVersion)
                throw new Error("Shared-version dependency conflict: shared approval missing or changed");
        }
        return remoteBlobs;
    }
    async approve(target: FlowTarget, request: ApprovalRequest): Promise<ApprovalIntent> {
        return this.locks.withLock("checkout", this.store.checkout, "approve", async () => {
            if (request.workflow.specId !== target.specId || request.workflow.scope !== target.scope || request.workflow.repoId !== target.repoId)
                throw new Error("Approval request identity mismatch");
            const { draft, workflow, remoteState } = await this.store.readFlow(target);
            if (remoteState?.missing)
                throw new Error("Remote workflow is missing; publication blocked");
            if (!draft || (draft.changedStages[request.stageId]?.revision ?? draft.revision) !== request.revision || draft.currentStageId !== request.stageId)
                throw new Error("Draft revision/stage mismatch");
            if (!workflow.stages.some(s => s.id === request.stageId))
                throw new Error("Stage outside flow scope");
            if (draft.conflict)
                throw new Error("Target flow conflict: " + draft.conflict);
            if (request.sharedVersion && request.sharedVersion !== draft.sharedVersion)
                throw new Error("Shared-version dependency conflict");
            if ((request.stageId === "test" || request.stageId === "build") && (!request.codeFingerprint || !request.validateEvidence))
                throw new Error("Check approval requires fingerprint and live evidence validation");
            await request.validateEvidence?.();
            const eventId = request.eventId ?? randomUUID();
            const existing = await this.store.readIntent(target, eventId);
            if (existing)
                return this.executeIntent(existing);
            const pending = (await this.store.listIntents(target)).find(intent => intent.status !== 'complete');
            if (pending) throw new Error('Approval publication is pending for event ' + pending.eventId + '. Retry that approval before submitting another decision.');
            const publishedStage = workflow.stages.find(s => s.id === request.stageId)!;
            // DEVELOP can publish new report decisions at the approved plan revision.
            const newReport = request.stageId === "develop" && request.workflow.stages.find(s => s.id === "develop")?.subtasks?.some(task =>
                task.review?.status === "approved" && !publishedStage.subtasks?.some(previous => previous.id === task.id && previous.review?.status === "approved" && previous.review.id === task.review!.id));
            if (publishedStage.gate.status === "approved" && publishedStage.gate.approvedRevision === request.revision && !newReport)
                throw new Error("Stage revision already approved. Reopen the stage before reviewing new changes.");
            const remoteHead = await this.fetch();
            await this.checkConflict(target, draft, remoteHead);
            const source = structuredClone(workflow);
            source.currentStageId = request.workflow.currentStageId;
            source.acceptanceCriteria = request.workflow.acceptanceCriteria;
            source.codingReferences = request.workflow.codingReferences;
            if (target.scope === "e2e") source.sharedVersion = request.workflow.sharedVersion;
            const proposedStage = request.workflow.stages.find(s => s.id === request.stageId);
            if (!proposedStage)
                throw new Error("Stage outside flow scope");
            if (proposedStage.revision > 0 && proposedStage.revision !== request.revision)
                throw new Error("Approval stage revision mismatch");
            if (proposedStage.evidence && (!request.codeFingerprint || proposedStage.evidence.codeFingerprint !== request.codeFingerprint || proposedStage.evidence.codeChanged))
                throw new Error("Approval evidence fingerprint mismatch");
            for (const task of proposedStage.subtasks ?? [])
                if (task.review?.status === "approved" && (task.review.developRevision !== request.revision || !request.codeFingerprint || task.review.codeFingerprint !== request.codeFingerprint))
                    throw new Error("Approved report revision or fingerprint mismatch");
            source.stages = source.stages.map(s => s.id === request.stageId ? structuredClone(proposedStage) : s);
            const sourceStage = source.stages.find(s => s.id === request.stageId);
            if (!sourceStage)
                throw new Error("Stage outside flow scope");
            sourceStage.gate = { status: "approved", approvedRevision: request.revision };
            sourceStage.aiStatus = "done";
            const snapshot = serializePublicWorkflow(source);
            if (snapshot.specId !== target.specId || snapshot.scope !== target.scope || snapshot.repoId !== target.repoId)
                throw new Error("Flow identity mismatch");
            snapshot.revision = Math.max(workflow.revision, request.workflow.revision, draft.revision);
            const stage = snapshot.stages.find(s => s.id === request.stageId)!;
            stage.revision = request.revision;
            stage.gate = { status: "approved", approvedRevision: request.revision, reviewedAt: new Date().toISOString(), actor: "human" };
            stage.aiStatus = "done";
            snapshot.approvals.push({ eventId, stageId: request.stageId, revision: request.revision, at: new Date().toISOString(), actor: "human", sharedVersion: request.sharedVersion ?? draft.sharedVersion, codeFingerprint: request.codeFingerprint });
            const allFiles = { ...await this.store.snapshotFiles(target), ...request.frozenFiles };
            const prefix = this.store.flowRelativePath(target) + "/";
            const names = new Set(["artifacts/" + request.stageId + ".md", "artifacts/" + request.stageId + ".json", ...(request.approvedFiles ?? [])]);
            const artifact = stage.artifact;
            if (stage.id === "requirements" && artifact?.kind === "requirements")
                stage.artifact = { kind: "markdown", path: artifact.path };
            if (artifact) {
                names.add(artifact.path);
                if (artifact.kind === "requirements")
                    names.add(artifact.dataPath);
            }
            for (const task of stage.subtasks ?? [])
                if (task.review?.status === "approved")
                    names.add(task.review.reportPath);
            // A report approval must not republish locally replaced, already-approved plan/report bytes.
            const previous = workflow.stages.find(s => s.id === request.stageId);
            const previouslyApproved = new Set<string>();
            if (previous?.revision === request.revision && previous.gate.status === "approved") {
                if (previous.artifact) {
                    previouslyApproved.add(previous.artifact.path);
                    if (previous.artifact.kind === "requirements") previouslyApproved.add(previous.artifact.dataPath);
                }
                for (const task of previous.subtasks ?? []) if (task.review?.status === "approved") previouslyApproved.add(task.review.reportPath);
            }
            const files: Record<string, string | null> = {};
            for (const name of names) {
                const path = name.startsWith(prefix) ? name : prefix + safeRelative(name);
                if (!(path === prefix + "workflow.json" || ["artifacts/", "impl-logs/", "reviews/", "evidence/"].some(bucket => path.startsWith(prefix + bucket))))
                    throw new Error("Invalid approval artifact path");
                if (request.stageId === "requirements" && (path === prefix + "artifacts/requirements.json" || artifact?.kind === "requirements" && path === prefix + safeRelative(artifact.dataPath)))
                    files[path] = null;
                else if (previouslyApproved.has(path.slice(prefix.length)) && !request.frozenFiles?.[path] && remoteHead)
                    files[path] = (await runGitBuffer(this.store.checkout, ["show", remoteHead + ":" + path])).toString("base64");
                else if (path in allFiles)
                    files[path] = allFiles[path];
                else if (path in draft.baseBlobs)
                    files[path] = null;
            }
            if (target.scope === "shared" && request.stageId === "requirements")
                snapshot.sharedVersion = createHash("sha256").update(JSON.stringify({ criteria: snapshot.acceptanceCriteria, requirements: files[prefix + "artifacts/requirements.md"] ?? "" })).digest("hex");
            else if (target.scope === "shared" && snapshot.stages.filter(s => !s.skipped).every(s => s.gate.status === "approved"))
                snapshot.sharedVersion = createHash("sha256").update(JSON.stringify({ criteria: snapshot.acceptanceCriteria, spec: files[prefix + "artifacts/spec.md"] ?? "" })).digest("hex");
            PublicWorkflowSchema.parse(snapshot);
            const tracked = await this.blobs(remoteHead, "");
            const metadataPath = (this.store.rootDir === "." ? "" : this.store.rootDir + "/") + "specs/" + target.specId + "/spec.json";
            if (target.scope === "shared" && !tracked[metadataPath])
                files[metadataPath] = Buffer.from(JSON.stringify(await this.store.readSpec(target.specId), null, 2) + String.fromCharCode(10)).toString("base64");
            const oldIgnore = tracked[".gitignore"] ? await this.git(["show", remoteHead + ":.gitignore"]) : "";
            const ignorePrefix = this.store.rootDir === "." ? "" : this.store.rootDir + "/";
            const ignoreRules = ["/" + ignorePrefix + "specs/*/shared/localData/", "/" + ignorePrefix + "specs/*/dev/*/localData/", "/" + ignorePrefix + "specs/*/e2e/localData/"];
            const missingRules = ignoreRules.filter(rule => !oldIgnore.split(/\r?\n/).includes(rule));
            if (missingRules.length)
                files[".gitignore"] = Buffer.from(oldIgnore + (oldIgnore && !oldIgnore.endsWith("\n") ? "\n" : "") + missingRules.join("\n") + "\n").toString("base64");
            files[this.store.flowRelativePath(target) + "/workflow.json"] = Buffer.from(JSON.stringify(snapshot, null, 2) + "\n").toString("base64");
            const workflowBaseHash = (await this.git(["hash-object", "-w", "--stdin"], { input: await readFile(join(this.store.flowPath(target), "workflow.json")) })).trim();
            const intent: ApprovalIntent = { workflowBaseHash, frozenDraft: structuredClone(draft), eventId, target, revision: request.revision, stageId: request.stageId, baseCommit: draft.baseCommit, baseBlobs: draft.baseBlobs, sharedVersion: draft.sharedVersion, files, status: "prepared", createdAt: new Date().toISOString() };
            if (request.jiraCommentPlan) intent.jiraCommentPlan = structuredClone(request.jiraCommentPlan);
            if (request.jiraMilestoneTracking) intent.jiraMilestoneTracking = true;
            if (this.preparePublication) { intent.originalFiles = structuredClone(files); intent.publication = { status: "pending" }; intent.publicationProfile = request.publicationProfile; }
            await this.store.saveIntent(target, intent);
            return this.executeIntent(intent, remoteHead);
        });
    }
    async retryApproval(target: FlowTarget, eventId: string, validate?: (intent: ApprovalIntent) => Promise<void>) {
        return this.locks.withLock("checkout", this.store.checkout, "retry-approval", async () => {
            const intent = await this.store.readIntent(target, eventId);
            if (!intent)
                throw new Error("Approval intent not found");
            return this.executeIntent(intent, undefined, validate);
        });
    }
    async eventCommit(intent: ApprovalIntent, head: string) {
        if (!head)
            return null;
        const path = this.store.flowRelativePath(intent.target) + "/workflow.json";
        const commits = (await this.git(["log", "--format=%H", head, "--", path])).trim().split("\n").filter(Boolean);
        for (const commit of commits.reverse()) {
            const flow = await this.readRemoteWorkflow(intent.target, commit);
            if (flow?.approvals.some(a => a.eventId === intent.eventId))
                return commit;
        }
        return null;
    }
    async buildCommit(intent: ApprovalIntent, parent: string) {
        const temp = await mkdtemp(join(tmpdir(), "specflow-index-"));
        const env = { GIT_INDEX_FILE: join(temp, "index") };
        try {
            await this.git(parent ? ["read-tree", parent] : ["read-tree", "--empty"], { env });
            const prefix = this.store.flowRelativePath(intent.target) + "/";
            for (const [path, base64] of Object.entries(intent.files)) {
                const metadataPath = (this.store.rootDir === "." ? "" : this.store.rootDir + "/") + "specs/" + intent.target.specId + "/spec.json";
                const infrastructure = path === ".gitignore" || (intent.target.scope === "shared" && path === metadataPath);
                if (path.split("/").includes("localData") || (!infrastructure && (!path.startsWith(prefix) || !(path === prefix + "workflow.json" || ["artifacts/", "impl-logs/", "reviews/", "evidence/"].some(p => path.startsWith(prefix + p))))))
                    throw new Error("Approval snapshot contains an out-of-scope path");
                safeRelative(path);
                if (base64 === null)
                    await this.git(["update-index", "--force-remove", "--", path], { env });
                else {
                    const hash = (await this.git(["hash-object", "-w", "--stdin"], { input: Buffer.from(base64, "base64") })).trim();
                    await this.git(["update-index", "--add", "--cacheinfo", "100644", hash, path], { env });
                }
            }
            const tree = (await this.git(["write-tree"], { env })).trim();
            return await commitWorkspaceTree(this.store.checkout, tree, parent, "Specflow approval " + intent.eventId);
        }
        finally {
            await rm(temp, { recursive: true, force: true });
        }
    }
    async executeIntent(intent: ApprovalIntent, fetched?: string, validate?: (intent: ApprovalIntent) => Promise<void>): Promise<ApprovalIntent> {
        if (intent.status === "complete")
            return intent;
        try {
            const remoteHead = fetched ?? await this.fetch();
            const existing = await this.eventCommit(intent, remoteHead);
            if (existing) {
                intent.commit = existing;
                return this.finishIntent(intent, remoteHead);
            }
            await this.checkConflict(intent.target, intent, remoteHead);
            await validate?.(intent);
            if (intent.publication?.status === "pending") {
                if (!this.preparePublication) throw new Error("English publication translator is unavailable");
                const translated = await this.preparePublication(structuredClone(intent));
                const path = this.store.flowRelativePath(intent.target) + "/workflow.json";
                const snapshot = PublicWorkflowSchema.parse(JSON.parse(Buffer.from(translated[path]!, "base64").toString("utf8")));
                if (intent.target.scope === "shared" && intent.stageId === "requirements")
                    snapshot.sharedVersion = createHash("sha256").update(JSON.stringify({ criteria: snapshot.acceptanceCriteria, requirements: translated[this.store.flowRelativePath(intent.target) + "/artifacts/requirements.md"] ?? "" })).digest("hex");
                else if (intent.target.scope === "shared" && snapshot.stages.filter(stage => !stage.skipped).every(stage => stage.gate.status === "approved"))
                    snapshot.sharedVersion = createHash("sha256").update(JSON.stringify({ criteria: snapshot.acceptanceCriteria, spec: translated[this.store.flowRelativePath(intent.target) + "/artifacts/spec.md"] ?? "" })).digest("hex");
                translated[path] = Buffer.from(JSON.stringify(snapshot, null, 2) + "\n").toString("base64");
                intent.files = translated;
                intent.publication.status = "ready";
                await this.store.saveIntent(intent.target, intent);
            }
            await validate?.(intent);
            intent.commit = await this.buildCommit(intent, remoteHead);
            intent.status = "committed";
            delete intent.error;
            await this.store.saveIntent(intent.target, intent);
            await validate?.(intent);
            if (this.remote)
                await this.git(["push", this.remote, intent.commit + ":refs/heads/" + this.branch]);
            return this.finishIntent(intent, intent.commit);
        }
        catch (error) {
            intent.status = "failed";
            intent.error = (error as Error).message;
            await this.store.saveIntent(intent.target, intent);
            return intent;
        }
    }
    async fileMatches(path: string, hash?: string) {
        try {
            const actual = (await this.git(["hash-object", "--stdin"], { input: await readFile(await containedPath(this.store.checkout, path)) })).trim();
            return actual === hash;
        }
        catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT")
                return !hash;
            throw e;
        }
    }
    async integrate(commit: string, protectedPrefixes: string[] = [], frozen?: Record<string, string | null>) {
        const journalPath = resolve(this.store.checkout, (await this.git(["rev-parse", "--git-path", "specflow-integration.local.json"])).trim());
        type Entry = {
            beforeIndex?: string;
            beforeWorktree?: string;
            after?: string;
            index: boolean;
            worktree: boolean;
        };
        type Journal = {
            from: string;
            to: string;
            entries: Record<string, Entry>;
        };
        const indexHashes = async () => {
            const hashes: Record<string, string> = {};
            for (const record of (await this.git(["ls-files", "--stage", "-z"])).split(String.fromCharCode(0)).filter(Boolean)) {
                const tab = record.indexOf(String.fromCharCode(9));
                const parts = record.slice(0, tab).split(" ");
                if (parts[2] !== "0")
                    throw new Error("Resolve conflicted Git index before integration");
                hashes[record.slice(tab + 1)] = parts[1];
            }
            return hashes;
        };
        const worktreeHash = async (path: string) => {
            try {
                return (await this.git(["hash-object", "--stdin"], { input: await readFile(await containedPath(this.store.checkout, path)) })).trim();
            }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT")
                    return undefined;
                throw error;
            }
        };
        const replay = async (journal: Journal) => {
            for (const path of Object.keys(journal.entries)) {
                if (path.split("/").includes("localData"))
                    throw new Error("Integration journal contains forbidden localData");
                safeRelative(path);
            }
            const head = await this.head();
            if (head !== journal.from && head !== journal.to)
                throw new Error("Integration journal HEAD changed; native Git resolution required");
            for (const [path, entry] of Object.entries(journal.entries))
                if (entry.worktree) {
                    const current = await worktreeHash(path);
                    if (current !== entry.beforeWorktree && current !== entry.after)
                        continue;
                    const full = await containedPath(this.store.checkout, path);
                    if (entry.after)
                        await atomicWrite(full, await runGitBuffer(this.store.checkout, ["cat-file", "blob", entry.after]));
                    else
                        await rm(full, { force: true });
                }
            if (head !== journal.to)
                await this.git(["update-ref", "HEAD", journal.to, ...(head ? [head] : [])]);
            const index = await indexHashes();
            for (const [path, entry] of Object.entries(journal.entries))
                if (entry.index) {
                    if (index[path] !== entry.beforeIndex && index[path] !== entry.after)
                        continue;
                    if (entry.after)
                        await this.git(["update-index", "--add", "--cacheinfo", "100644", entry.after, path]);
                    else
                        await this.git(["update-index", "--force-remove", "--", path]);
                }
            await rm(journalPath, { force: true });
        };
        const pending = await readJson<Journal | null>(journalPath, null);
        if (pending)
            await replay(pending);
        const head = await this.head();
        if (head === commit && !frozen)
            return;
        const old = await this.blobs(head, "");
        const next = await this.blobs(commit, "");
        const index = await indexHashes();
        const entries: Record<string, Entry> = {};
        for (const path of new Set([...Object.keys(old), ...Object.keys(next)])) {
            if (path.split("/").includes("localData"))
                throw new Error("Remote contains forbidden localData");
            if (protectedPrefixes.some(prefix => path === prefix || path.startsWith(prefix + "/")))
                continue;
            if (old[path] === next[path] && (!frozen || !(path in frozen) || frozen[path] === null))
                continue;
            const current = await worktreeHash(path);
            let frozenHash: string | undefined;
            if (frozen && path in frozen && frozen[path] !== null)
                frozenHash = (await this.git(["hash-object", "--stdin"], { input: Buffer.from(frozen[path]!, "base64") })).trim();
            if (old[path] === next[path] && (current === next[path] || current !== frozenHash))
                continue;
            entries[path] = { beforeIndex: index[path], beforeWorktree: current, after: next[path], index: index[path] === old[path] || index[path] === next[path], worktree: current === old[path] || current === next[path] || (frozenHash !== undefined && current === frozenHash) };
        }
        const journal: Journal = { from: head, to: commit, entries };
        await writeJson(journalPath, journal);
        await replay(journal);
    }
    async finishIntent(intent: ApprovalIntent, head: string) {
        await this.integrate(head, [], intent.originalFiles ?? intent.files);
        const flow = await this.store.readFlow(intent.target);
        const frozenWorkflow = intent.files[this.store.flowRelativePath(intent.target) + "/workflow.json"];
        if (!frozenWorkflow)
            throw new Error("Approval workflow snapshot missing");
        const publishedWorkflow = await this.readRemoteWorkflow(intent.target, head);
        if (!publishedWorkflow)
            throw new Error("Published approval workflow missing");
        const workflowPath = this.store.flowRelativePath(intent.target) + "/workflow.json";
        const publishedBytes = await runGitBuffer(this.store.checkout, ["show", head + ":" + workflowPath]);
        const currentWorkflowBytes = await readFile(await containedPath(this.store.checkout, workflowPath));
        const currentWorkflowHash = (await this.git(["hash-object", "--stdin"], { input: currentWorkflowBytes })).trim();
        const publishedWorkflowHash = (await this.git(["hash-object", "--stdin"], { input: publishedBytes })).trim();
        const frozenWorkflowHash = (await this.git(["hash-object", "--stdin"], { input: Buffer.from(frozenWorkflow, "base64") })).trim();
        const workflowFileEdited = currentWorkflowHash !== intent.workflowBaseHash && currentWorkflowHash !== publishedWorkflowHash && currentWorkflowHash !== frozenWorkflowHash;
        if (workflowFileEdited) {
            const local = PublicWorkflowSchema.parse(JSON.parse(currentWorkflowBytes.toString("utf8")));
            const draft = flow.draft ?? { revision: intent.revision, currentStageId: local.currentStageId, baseCommit: intent.baseCommit, baseBlobs: intent.baseBlobs, changedStages: {} };
            let baseline: PublicWorkflow | null = null;
            if (intent.workflowBaseHash)
                try {
                    baseline = PublicWorkflowSchema.parse(JSON.parse(await this.git(["cat-file", "blob", intent.workflowBaseHash])));
                }
                catch {
                }
            const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
            let conflict = false;
            const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
            const mergeDelta = (base: unknown, edited: unknown, current: unknown): Record<string, unknown> => {
                const before = isObject(base) ? base : {};
                const after = isObject(edited) ? edited : {};
                const overlay = isObject(current) ? { ...current } : {};
                for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
                    if (same(before[key], after[key]))
                        continue;
                    if (isObject(before[key]) && isObject(after[key])) {
                        overlay[key] = mergeDelta(before[key], after[key], overlay[key]);
                        continue;
                    }
                    if (after[key] === undefined || (key in overlay && !same(overlay[key], before[key]) && !same(overlay[key], after[key]))) {
                        conflict = true;
                        continue;
                    }
                    overlay[key] = after[key];
                }
                return overlay;
            };
            // Stage overlays are shallow: recovered nested deltas must carry
            // complete objects from the published baseline before persisting.
            const materialize = (base: unknown, delta: Record<string, unknown>): Record<string, unknown> => {
                const result = isObject(base) ? { ...base } : {};
                for (const [key, value] of Object.entries(delta))
                    result[key] = isObject(value) ? materialize(result[key], value) : value;
                return result;
            };
            if (baseline) {
                if (local.currentStageId !== baseline.currentStageId) {
                    if (draft.currentStageId === intent.frozenDraft?.currentStageId || draft.currentStageId === local.currentStageId)
                        draft.currentStageId = local.currentStageId;
                    else
                        conflict = true;
                }
                if (local.revision !== baseline.revision) {
                    if (draft.revision === intent.frozenDraft?.revision || draft.revision === local.revision)
                        draft.revision = local.revision;
                    else
                        conflict = true;
                }
                for (const stage of local.stages) {
                    const before = baseline.stages.find(s => s.id === stage.id);
                    const delta = mergeDelta(before, stage, draft.changedStages[stage.id]);
                    if (Object.keys(delta).length) {
                        const publishedStage = publishedWorkflow.stages.find(s => s.id === stage.id);
                        const complete = materialize(publishedStage, delta);
                        for (const key of Object.keys(delta))
                            delta[key] = complete[key];
                        draft.changedStages[stage.id] = delta as Partial<Stage>;
                    }
                }
                const fields = (workflow: PublicWorkflow) => ({ acceptanceCriteria: workflow.acceptanceCriteria, codingReferences: workflow.codingReferences, sharedVersion: workflow.sharedVersion });
                draft.workflowChanges = mergeDelta(fields(baseline), fields(local), draft.workflowChanges) as LocalDraftState["workflowChanges"];
            }
            else
                conflict = true;
            if (conflict)
                draft.conflict = "Workflow-file recovery conflict; saved draft retained and file edits preserved in local history";
            const history = await this.store.saveLocalHistory(intent.target, intent.stageId, draft.revision, { kind: "workflow-file-edit", content: currentWorkflowBytes.toString("utf8") });
            draft.historyRefs = [...(draft.historyRefs ?? []), history];
            await this.store.saveDraft(intent.target, draft);
            flow.draft = (await this.store.readFlow(intent.target)).draft;
        }
        await atomicWrite(await containedPath(this.store.checkout, workflowPath), publishedBytes);
        await this.store.saveRemoteState(intent.target, { published: true, missing: false, lastSeenCommit: head });
        let changed = workflowFileEdited;
        let stageChanged = workflowFileEdited;
        const prefix = this.store.flowRelativePath(intent.target) + "/";
        for (const [path, base64] of Object.entries(intent.files)) {
            if (path.endsWith("/workflow.json"))
                continue;
            try {
                if ((await readFile(await containedPath(this.store.checkout, path))).toString("base64") !== base64) {
                    changed = true;
                    if (path.startsWith(prefix)) stageChanged = true;
                }
            }
            catch (e) {
                if ((e as NodeJS.ErrnoException).code === "ENOENT") {
                    if (base64 !== null) {
                        changed = true;
                        if (path.startsWith(prefix)) stageChanged = true;
                    }
                }
                else
                    throw e;
            }
        }
        if (flow.draft) {
            const draft = flow.draft;
            const frozen = intent.frozenDraft;
            const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
            const stageComments = (d: LocalDraftState) => (d.comments ?? []).filter(c => c.stageId === intent.stageId);
            const selected = new Set(Object.keys(intent.files));
            const selectedRef = (ref: string) => selected.has(ref) || selected.has(prefix + ref);
            const unchangedStage = frozen && same(draft.changedStages[intent.stageId], frozen.changedStages[intent.stageId]) && same(stageComments(draft), stageComments(frozen)) && same(draft.commentResults?.[intent.stageId as StageId], frozen.commentResults?.[intent.stageId as StageId]);
            // Remove only state reviewed in this intent, even when publication translated its prose.
            if (intent.originalFiles && !stageChanged && unchangedStage) {
                for (const [key, value] of Object.entries(draft.workflowChanges ?? {})) {
                    if (same(value, frozen?.workflowChanges?.[key as keyof NonNullable<LocalDraftState['workflowChanges']>])) delete draft.workflowChanges![key as keyof NonNullable<LocalDraftState['workflowChanges']>];
                }
            }
            // Infrastructure edits remain local without keeping an approved stage pending.
            if (!stageChanged && unchangedStage) {
                const pendingReports = draft.changedStages[intent.stageId]?.subtasks?.some(task => task.review?.status === "pending_review");
                if (!pendingReports) {
                    delete draft.changedStages[intent.stageId];
                    if (draft.currentStageId === intent.stageId) draft.currentStageId = publishedWorkflow.currentStageId;
                }
                draft.comments = draft.comments?.filter(c => c.stageId !== intent.stageId);
                if (draft.commentResults) delete draft.commentResults[intent.stageId as StageId];
                draft.artifactRefs = draft.artifactRefs?.filter(ref => !selectedRef(ref));
            }
            let unselectedChanges = false;
            const currentFiles = await this.store.snapshotFiles(intent.target);
            for (const path of new Set([...Object.keys(intent.baseBlobs), ...Object.keys(currentFiles)])) {
                if (path.endsWith("/workflow.json") || selected.has(path))
                    continue;
                const bytes = currentFiles[path];
                if (bytes === undefined || bytes === null) {
                    if (intent.baseBlobs[path]) {
                        unselectedChanges = true;
                        draft.deletedArtifacts = [...new Set([...(draft.deletedArtifacts ?? []), path])];
                    }
                    continue;
                }
                const hash = (await this.git(["hash-object", "--stdin"], { input: Buffer.from(bytes, "base64") })).trim();
                if (hash !== intent.baseBlobs[path])
                    unselectedChanges = true;
            }
            const laterVersion = !frozen || draft.version !== frozen.version;
            const hasState = Object.keys(draft.commentResults ?? {}).length > 0 || Object.keys(draft.changedStages).length > 0 || (draft.comments?.length ?? 0) > 0 || (draft.artifactRefs?.length ?? 0) > 0 || (draft.historyRefs?.length ?? 0) > 0 || (draft.deletedArtifacts?.length ?? 0) > 0 || Object.keys(draft.workflowChanges ?? {}).length > 0 || unselectedChanges || changed || laterVersion;
            if (!hasState && draft.revision === intent.revision)
                await this.store.clearDraft(intent.target);
            else {
                draft.baseCommit = head;
                draft.baseBlobs = await this.blobs(head, this.store.flowRelativePath(intent.target));
                await this.store.saveDraft(intent.target, draft);
            }
        }
        intent.status = "complete";
        intent.completedAt = new Date().toISOString();
        delete intent.error;
        await this.store.saveIntent(intent.target, intent);
        return intent;
    }
    async sync(): Promise<SyncResult> {
        return this.locks.withLock("checkout", this.store.checkout, "sync", async () => {
            try {
                const head = await this.fetch();
                const conflicts: string[] = [];
                const missing: string[] = [];
                const missingPrefixes: string[] = [];
                for (const target of await this.store.listFlows()) {
                    const flow = await this.store.readFlow(target);
                    const prefix = this.store.flowRelativePath(target);
                    const remote = await this.readRemoteWorkflow(target, head);
                    if (!remote) {
                        const wasPublished = flow.remoteState?.published || Object.keys(await this.blobs(await this.head(), prefix)).length > 0 || Object.keys(flow.draft?.baseBlobs ?? {}).length > 0;
                        if (wasPublished) {
                            missing.push(prefix);
                            missingPrefixes.push(prefix);
                            if (target.scope === "shared")
                                missingPrefixes.push(prefix.slice(0, -"/shared".length));
                            await this.store.saveRemoteState(target, { published: true, missing: true, lastSeenCommit: flow.remoteState?.lastSeenCommit ?? await this.head() });
                            if (flow.draft) {
                                flow.draft.conflict = "Remote workflow disappeared";
                                await this.store.saveDraft(target, flow.draft);
                            }
                        }
                        continue;
                    }
                    await this.store.saveRemoteState(target, { published: true, missing: false, lastSeenCommit: head });
                    if (flow.draft)
                        try {
                            await this.checkConflict(target, flow.draft, head);
                        }
                        catch (error) {
                            conflicts.push(prefix);
                            flow.draft.conflict = (error as Error).message;
                            await this.store.saveDraft(target, flow.draft);
                        }
                }
                const protectedPrefixes = await this.store.listFlows();
                const protectedDrafts: string[] = [];
                for (const target of protectedPrefixes)
                    if ((await this.store.readFlow(target)).draft)
                        protectedDrafts.push(this.store.flowRelativePath(target));
                await this.integrate(head, [...protectedDrafts, ...missingPrefixes]);
                return { status: "synced", commit: head, conflicts, missing };
            }
            catch (error) {
                return { status: "failed", conflicts: [], missing: [], error: (error as Error).message };
            }
        });
    }
    async readHistory(target: FlowTarget, commit: string, relativePath: string) {
        if (!/^[0-9a-f]{40,64}$/.test(commit))
            throw new Error("History requires a commit hash");
        return this.git(["show", commit + ":" + this.store.flowRelativePath(target) + "/" + safeRelative(relativePath)]);
    }
    async approvalHistory(target: FlowTarget) {
        const head = await this.head();
        const flow = await this.readRemoteWorkflow(target, head);
        const result: Array<{
            eventId: string;
            commit: string;
            stageId: string;
            revision: number;
        }> = [];
        for (const record of flow?.approvals ?? []) {
            const intent = { eventId: record.eventId, target } as ApprovalIntent;
            const commit = await this.eventCommit(intent, head);
            if (commit)
                result.push({ ...record, commit });
        }
        return result;
    }
}
