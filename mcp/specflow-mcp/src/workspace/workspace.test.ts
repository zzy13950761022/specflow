import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { WorkspaceStore, WorkspaceConfig, WorkspaceLocks, GitWorkspace, normalizeGitUrl, normalizeRootDir, serializePublicWorkflow } from "./index.js";
let root: string;
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sf-foundations-"));
});
afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});
describe("workspace persistence", () => {
    it("isolates nested scope drafts and runtime and writes root gitignore", async () => {
        const store = new WorkspaceStore(join(root, "checkout"), "team/specflow");
        await store.initialize();
        const spec = await store.createSpec({ ticketId: "CX-1", title: "Test" });
        const a = { specId: spec.specId, scope: "shared" as const };
        const b = { specId: spec.specId, scope: "dev" as const, repoId: "service" };
        await store.createDev(spec.specId, "service", "v1");
        await store.saveDraft(a, { revision: 1, currentStageId: "spec", baseCommit: "abc", baseBlobs: {}, changedStages: { spec: { revision: 1 } } });
        await store.saveRuntime(a, { status: "running", runId: "r1", pid: process.pid, claims: { a: "b" } });
        expect((await store.readFlow(a)).workflow.stages).toHaveLength(2);
        expect((await store.readFlow(b)).workflow.stages).toHaveLength(6);
        expect((await store.readFlow(b)).draft).toBeNull();
        expect((await store.readFlow(a)).runtime?.runId).toBe("r1");
        expect(await readFile(join(root, "checkout", ".gitignore"), "utf8")).toContain("/team/specflow/specs/*/dev/*/localData/");
    });
    it("public serialization strips runtime, claims, pending reviews and raw check paths", () => {
        const value = serializePublicWorkflow({ specId: "CX--id", scope: "dev", repoId: "r", revision: 2, currentStageId: "develop", runtime: { pid: 1 }, stages: [{ id: "develop", revision: 2, aiStatus: "in_progress", aiCapability: "auto", gate: { status: "pending_review" }, activeCheck: { pid: 2 }, subtasks: [{ id: "t", description: "task", status: "running", claimId: "secret", review: { status: "pending_review" } }] }] });
        expect(JSON.stringify(value)).not.toMatch(/secret|pending_review|activeCheck|pid|in_progress/);
        expect(value.stages[0].subtasks?.[0].description).toBe("task");
    });
    it("normalizes identities and validates root traversal", () => {
        expect(normalizeGitUrl("git@github.com:Team/Service.git")).toBe(normalizeGitUrl("https://github.com/Team/Service"));
        expect(normalizeRootDir("team/./specflow")).toBe("team/specflow");
        expect(() => normalizeRootDir("../x")).toThrow();
        expect(normalizeRootDir("/tmp")).toBe("tmp");
    });
    it("deduplicates coding presets across centers and preserves preferences", async () => {
        const config = new WorkspaceConfig(root);
        const a = await config.addCenter({ name: "A", url: "https://example.com/a.git", branch: "main", rootDir: "team" });
        const b = await config.addCenter({ name: "B", url: "https://example.com/b.git", branch: "main" });
        await config.importCodingPresets(a.remoteId, { schemaVersion: 1, repositories: [{ url: "git@github.com:team/service.git", name: "service" }] });
        await config.importCodingPresets(b.remoteId, { schemaVersion: 1, repositories: [{ url: "https://github.com/team/service", name: "same" }] });
        expect((await config.read()).codingRepositories).toHaveLength(1);
        await config.setShowSpecs(a.remoteId, false);
        await expect(config.importCodingPresets(a.remoteId, { repositories: [{ url: 1 }] })).rejects.toThrow();
        expect((await config.read()).centers.find(c => c.remoteId === a.remoteId)?.showSpecs).toBe(false);
    });
    it("locks canonical resources across operations", async () => {
        const locks = new WorkspaceLocks(root);
        const release = await locks.acquire("checkout", root, "one");
        await expect(locks.acquire("checkout", root, "two")).rejects.toThrow(/locked/);
        await release();
        await locks.withLock("checkout", root, "three", async () => {
        });
    });
});
describe("native Git transactions", () => {
    async function fixture() {
        const bare = join(root, "remote.git");
        await mkdir(bare);
        git(bare, "init", "--bare", "--initial-branch=main");
        const checkout = join(root, "checkout");
        git(root, "clone", bare, checkout);
        git(checkout, "config", "user.email", "test@example.com");
        git(checkout, "config", "user.name", "Test");
        const store = new WorkspaceStore(checkout, "nested");
        await store.initialize();
        const spec = await store.createSpec({ ticketId: "T-1", title: "Test" });
        git(checkout, "add", ".gitignore", "nested");
        git(checkout, "commit", "-m", "Initial");
        git(checkout, "push", "origin", "main");
        return { bare, checkout, store, spec, target: { specId: spec.specId, scope: "shared" as const } };
    }
    it("commits only frozen target files, excludes local runtime and supports history", async () => {
        const { bare, checkout, store, target } = await fixture();
        const ws = new GitWorkspace(store, { remote: "origin", branch: "main" });
        await ws.beginDraft(target, 1, "spec");
        await store.writeArtifact(target, "spec.md", "approved");
        await store.saveRuntime(target, { status: "running", pid: process.pid });
        await writeFile(join(checkout, "unrelated.txt"), "user draft");
        const flow = (await store.readFlow(target)).workflow;
        flow.stages[0].gate = { status: "approved", approvedRevision: 1 };
        flow.stages[0].revision = 1;
        const result = await ws.approve(target, { revision: 1, stageId: "spec", workflow: flow, eventId: "event-1" });
        expect(result.status).toBe("complete");
        expect(git(bare, "ls-tree", "-r", "--name-only", "main")).not.toMatch(/localData|unrelated/);
        expect(await ws.readHistory(target, result.commit!, "artifacts/spec.md")).toBe("approved");
        expect(await readFile(join(checkout, "unrelated.txt"), "utf8")).toBe("user draft");
        expect((await store.readFlow(target)).draft).toBeNull();
    });
    it("retains immutable approval intent after failed push and retries idempotently", async () => {
        const { bare, store, target } = await fixture();
        const ws = new GitWorkspace(store, { remote: "origin", branch: "main" });
        await ws.beginDraft(target, 1, "spec");
        await store.writeArtifact(target, "spec.md", "frozen");
        await writeFile(join(bare, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 493 });
        const flow = (await store.readFlow(target)).workflow;
        const failed = await ws.approve(target, { revision: 1, stageId: "spec", workflow: flow, eventId: "retry-1" });
        expect(failed.status).toBe("failed");
        expect((await store.readFlow(target)).draft).not.toBeNull();
        await store.writeArtifact(target, "spec.md", "later editing");
        await rm(join(bare, "hooks", "pre-receive"));
        const retried = await ws.retryApproval(target, "retry-1");
        expect(retried.status).toBe("complete");
        expect(await ws.readHistory(target, retried.commit!, "artifacts/spec.md")).toBe("frozen");
        expect((await ws.retryApproval(target, "retry-1")).commit).toBe(retried.commit);
        expect(await readFile(join(store.flowPath(target), "artifacts/spec.md"), "utf8")).toBe("later editing");
    });
    it("integrates unrelated repo changes and preserves conflicting draft base", async () => {
        const { bare, checkout, store, spec, target } = await fixture();
        await store.createDev(spec.specId, "repo-a", "v1");
        git(checkout, "add", "nested");
        git(checkout, "commit", "-m", "dev");
        git(checkout, "push", "origin", "main");
        const ws = new GitWorkspace(store, { remote: "origin", branch: "main" });
        const draft = await ws.beginDraft(target, 1, "spec");
        await store.writeArtifact(target, "spec.md", "my draft");
        const other = join(root, "other");
        git(root, "clone", bare, other);
        git(other, "config", "user.email", "test@example.com");
        git(other, "config", "user.name", "Test");
        await mkdir(join(other, "nested", "specs", spec.specId, "dev", "repo-a", "artifacts"), { recursive: true });
        await writeFile(join(other, "nested", "specs", spec.specId, "dev", "repo-a", "artifacts", "design.md"), "remote dev");
        git(other, "add", "nested");
        git(other, "commit", "-m", "other repo");
        git(other, "push");
        expect((await ws.sync()).conflicts).toEqual([]);
        expect(await readFile(join(store.flowPath({ specId: spec.specId, scope: "dev", repoId: "repo-a" }), "artifacts/design.md"), "utf8")).toBe("remote dev");
        await mkdir(join(other, "nested", "specs", spec.specId, "shared", "artifacts"), { recursive: true });
        await writeFile(join(other, "nested", "specs", spec.specId, "shared", "artifacts", "spec.md"), "remote shared");
        git(other, "add", "nested");
        git(other, "commit", "-m", "same flow");
        git(other, "push");
        expect((await ws.sync()).conflicts).toContain(store.flowRelativePath(target));
        expect((await store.readFlow(target)).draft?.baseCommit).toBe(draft.baseCommit);
        expect(await readFile(join(store.flowPath(target), "artifacts/spec.md"), "utf8")).toBe("my draft");
        await expect(ws.approve(target, { revision: 1, stageId: "spec", workflow: (await store.readFlow(target)).workflow, eventId: "conflict" })).rejects.toThrow(/conflict/);
    });
});
