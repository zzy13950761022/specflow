import { it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { WorkspaceStore, GitWorkspace, WorkspaceConfig } from "./index.js";
let root: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sf-review-"));
});
afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});
async function setup() {
    const bare = join(root, "remote.git");
    await mkdir(bare);
    git(bare, "init", "--bare", "--initial-branch=main");
    const checkout = join(root, "checkout");
    git(root, "clone", bare, checkout);
    await writeFile(join(checkout, "config.json"), "{}");
    git(checkout, "add", "config.json");
    git(checkout, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-m", "center");
    git(checkout, "push", "origin", "main");
    const store = new WorkspaceStore(checkout);
    await store.initialize();
    const spec = await store.createSpec({ ticketId: "T", title: "Review" });
    const target = { specId: spec.specId, scope: "shared" as const };
    const ws = new GitWorkspace(store, { remote: "origin", home: root });
    await ws.beginDraft(target, 1, "spec");
    await store.writeArtifact(target, "spec.md", "one");
    return { bare, checkout, store, spec, target, ws };
}
it("preserves domain-proposed stage and unrelated changed-stage overlays", async () => {
    const { store, target, ws } = await setup();
    const draft = (await store.readFlow(target)).draft!;
    draft.changedStages = { spec: { revision: 1 }, requirements: { revision: 2, gate: { status: "pending_review" } } };
    await store.saveDraft(target, draft);
    const flow = (await store.readFlow(target)).workflow;
    flow.currentStageId = "spec";
    await ws.approve(target, { revision: 1, stageId: "spec", workflow: flow });
    const read = await store.readFlow(target);
    expect(read.workflow.currentStageId).toBe("spec");
    expect(read.draft?.changedStages.requirements?.revision).toBe(2);
    expect(read.draft?.changedStages.spec).toBeUndefined();
});
it("preserves later same-revision state-only review and comment edits", async () => {
    const { bare, store, target, ws } = await setup();
    await writeFile(join(bare, "hooks/pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 493 });
    await ws.approve(target, { revision: 1, stageId: "spec", workflow: (await store.readFlow(target)).workflow, eventId: "later" });
    const draft = (await store.readFlow(target)).draft!;
    draft.changedStages.spec = { revision: 1, gate: { status: "needs_revision", comment: "later review" } };
    draft.comments = [{ stageId: "spec", revision: 1, verdict: "revise", comment: "later feedback", at: "now" }];
    await store.saveDraft(target, draft);
    await rm(join(bare, "hooks/pre-receive"));
    expect((await ws.retryApproval(target, "later")).status).toBe("complete");
    const read = await store.readFlow(target);
    expect(read.draft?.changedStages.spec?.gate.comment).toBe("later review");
    expect(read.draft?.comments?.[0].comment).toBe("later feedback");
});
for (const editedFile of ["ignore", "metadata"] as const)
    it("advances a retried approval while preserving unrelated " + editedFile + " edits", async () => {
        const { bare, checkout, store, spec, target, ws } = await setup();
        const draft = (await store.readFlow(target)).draft!;
        draft.changedStages.spec = { ...(await store.readFlow(target)).workflow.stages[0], revision: 1, aiStatus: "done", gate: { status: "pending_review" }, artifact: { kind: "markdown", path: "artifacts/spec.md" } };
        await store.saveDraft(target, draft);
        const proposed = (await store.readFlow(target)).effective;
        proposed.currentStageId = "requirements";
        await writeFile(join(bare, "hooks/pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 493 });
        const failed = await ws.approve(target, { revision: 1, stageId: "spec", workflow: proposed });
        expect(failed.status).toBe("failed");
        const path = editedFile === "ignore" ? ".gitignore" : "specs/" + spec.specId + "/spec.json";
        const content = editedFile === "ignore" ? await readFile(join(checkout, path), "utf8") + "custom-cache/\n" : JSON.stringify({ ...spec, title: "Locally edited title" }, null, 2);
        await writeFile(join(checkout, path), content);
        git(checkout, "add", path);
        const staged = git(checkout, "ls-files", "--stage", path);
        await rm(join(bare, "hooks/pre-receive"));
        expect((await ws.retryApproval(target, failed.eventId)).status).toBe("complete");
        const state = await store.readFlow(target);
        expect(state.workflow.currentStageId).toBe("requirements");
        expect(state.effective.currentStageId).toBe("requirements");
        expect(state.effective.stages[0].gate.status).toBe("approved");
        expect(state.draft?.changedStages.spec).toBeUndefined();
        expect(await readFile(join(checkout, path), "utf8")).toBe(content);
        expect(git(checkout, "ls-files", "--stage", path)).toBe(staged);
        expect(state.workflow.approvals).toHaveLength(1);
    });
it("rejects a second approval of an already published stage revision despite a stale local overlay", async () => {
    const { bare, store, target, ws } = await setup();
    const draft = (await store.readFlow(target)).draft!;
    draft.changedStages.spec = { ...(await store.readFlow(target)).workflow.stages[0], revision: 1, aiStatus: "done", gate: { status: "pending_review" }, artifact: { kind: "markdown", path: "artifacts/spec.md" } };
    await store.saveDraft(target, draft);
    const proposed = (await store.readFlow(target)).effective;
    proposed.currentStageId = "requirements";
    const first = await ws.approve(target, { revision: 1, stageId: "spec", workflow: proposed });
    expect(first.status).toBe("complete");
    const before = git(bare, "rev-parse", "main");
    const stale = await ws.beginDraft(target, 1, "spec");
    stale.changedStages.spec = draft.changedStages.spec;
    await store.saveDraft(target, stale);
    await expect(ws.approve(target, { revision: 1, stageId: "spec", workflow: proposed })).rejects.toThrow(/already approved/i);
    expect(git(bare, "rev-parse", "main")).toBe(before);
    expect((await store.readFlow(target)).workflow.approvals).toHaveLength(1);
});
for (const interruption of ["after-ref", "after-index"] as const)
    it("recovers exact approved index after interruption " + interruption, async () => {
        const { store, target, ws, checkout } = await setup();
        await writeFile(join(checkout, "user.txt"), "user staged");
        git(checkout, "add", "user.txt");
        const staged = git(checkout, "ls-files", "--stage", "user.txt");
        const original = ws.git.bind(ws);
        let did = false;
        ws.git = async (args, options) => {
            const value = await original(args, options);
            if (!did && ((interruption === "after-ref" && args[0] === "update-ref") || (interruption === "after-index" && args[0] === "update-index" && !options?.env?.GIT_INDEX_FILE && await ws.head() === git(checkout, "rev-parse", "origin/main")))) {
                did = true;
                throw new Error("simulated integration interruption");
            }
            return value;
        };
        let failed = false;
        try {
            failed = (await ws.approve(target, { revision: 1, stageId: "spec", workflow: (await store.readFlow(target)).workflow, eventId: interruption })).status === "failed";
        }
        catch {
            failed = true;
        }
        expect(did).toBe(true);
        expect(failed).toBe(true);
        const restarted = new GitWorkspace(store, { remote: "origin", home: root });
        expect((await restarted.retryApproval(target, interruption)).status).toBe("complete");
        expect(git(checkout, "ls-files", "--stage", "user.txt")).toBe(staged);
        expect(git(checkout, "diff", "--cached", "--name-only")).toBe("user.txt");
    });
it("rejects duplicate and reserved remote identifiers", async () => {
    const config = new WorkspaceConfig(root);
    await config.addCenter({ remoteId: "one", name: "A", url: "https://example.com/a", branch: "main" });
    await expect(config.addCenter({ remoteId: "one", name: "B", url: "https://example.com/b", branch: "main" })).rejects.toThrow(/remoteId/);
    await expect(config.addCenter({ remoteId: "local", name: "C", url: "https://example.com/c", branch: "main" })).rejects.toThrow(/reserved/);
});
it("preserves a genuinely staged artifact edit created after interrupted HEAD update", async () => {
    const { store, target, ws, checkout } = await setup();
    const original = ws.git.bind(ws);
    let interrupted = false;
    ws.git = async (args, options) => {
        const result = await original(args, options);
        if (args[0] === "update-ref" && !interrupted) {
            interrupted = true;
            throw new Error("crash after ref");
        }
        return result;
    };
    try {
        await ws.approve(target, { revision: 1, stageId: "spec", workflow: (await store.readFlow(target)).workflow, eventId: "staged-later" });
    }
    catch {
    }
    const path = store.flowRelativePath(target) + "/artifacts/spec.md";
    await store.writeArtifact(target, "spec.md", "later staged artifact");
    git(checkout, "add", path);
    const indexBefore = git(checkout, "ls-files", "--stage", path);
    const restarted = new GitWorkspace(store, { remote: "origin", home: root });
    expect((await restarted.retryApproval(target, "staged-later")).status).toBe("complete");
    expect(git(checkout, "ls-files", "--stage", path)).toBe(indexBefore);
    expect(await store.readArtifact(target, "spec.md")).toBe("later staged artifact");
    expect((await store.readFlow(target)).draft).not.toBeNull();
});
it("serializes multiprocess contention while collecting only dead unique owner entries", async () => {
    const resource = join(root, "resource");
    await mkdir(resource);
    const key = createHash("sha256").update("checkout:" + await realpath(resource)).digest("hex");
    const owners = join(root, "locks", key);
    await mkdir(owners, { recursive: true });
    await writeFile(join(owners, "dead-99999999.json"), JSON.stringify({ token: "dead", pid: 99999999, ticket: 1, choosing: false }));
    const events = join(root, "events.log");
    const script = "import {WorkspaceLocks} from './src/workspace/locks.ts';import {appendFile} from 'node:fs/promises';const locks=new WorkspaceLocks(process.argv[1]);for(let round=0;round<4;round++){let release;for(let attempt=0;attempt<1000;attempt++){try{release=await locks.acquire('checkout',process.argv[2],'child');break;}catch{await new Promise(r=>setTimeout(r,3));}}if(!release)throw new Error('timeout');await appendFile(process.argv[3],process.pid+' enter\\n');await new Promise(r=>setTimeout(r,8));await appendFile(process.argv[3],process.pid+' exit\\n');await release();}";
    await Promise.all(Array.from({ length: 5 }, () => new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, root, resource, events], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
        let error = "";
        child.stderr.on("data", d => error += d);
        child.on("error", reject);
        child.on("exit", code => code === 0 ? resolve() : reject(new Error(error)));
    })));
    const lines = (await readFile(events, "utf8")).trim().split("\n");
    let holder = "";
    for (const line of lines) {
        const [pid, event] = line.split(" ");
        if (event === "enter") {
            expect(holder).toBe("");
            holder = pid;
        }
        else {
            expect(holder).toBe(pid);
            holder = "";
        }
    }
    expect(holder).toBe("");
    expect(lines).toHaveLength(40);
    await expect(readFile(join(owners, "dead-99999999.json"), "utf8")).rejects.toThrow();
}, 20000);
