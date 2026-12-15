import { it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { WorkspaceStore, GitWorkspace } from "./index.js";
let root: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sf-recovery-"));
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
    await writeFile(join(checkout, "specflow.json"), "{}");
    git(checkout, "add", "specflow.json");
    git(checkout, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-m", "center");
    git(checkout, "push", "origin", "main");
    const store = new WorkspaceStore(checkout);
    await store.initialize();
    return { bare, checkout, store, ws: new GitWorkspace(store, { remote: "origin", home: root }) };
}
it("keeps a never-published flow approvable after sync and aligns the real index after first approval", async () => {
    const { checkout, store, ws } = await setup();
    const spec = await store.createSpec({ ticketId: "T", title: "Unpublished" });
    const target = { specId: spec.specId, scope: "shared" as const };
    await ws.beginDraft(target, 1, "spec");
    await ws.sync();
    expect((await store.readFlow(target)).draft?.conflict).toBeUndefined();
    await store.writeArtifact(target, "spec.md", "first");
    const result = await ws.approve(target, { revision: 1, stageId: "spec", workflow: (await store.readFlow(target)).workflow });
    expect(result.status).toBe("complete");
    expect(git(checkout, "diff", "--cached", "--name-only")).toBe("");
});
it("refuses to move HEAD over divergent user commits", async () => {
    const { bare, checkout, store, ws } = await setup();
    await writeFile(join(checkout, "local.txt"), "local");
    git(checkout, "add", "local.txt");
    git(checkout, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-m", "user local commit");
    const before = git(checkout, "rev-parse", "HEAD");
    const other = join(root, "other");
    git(root, "clone", bare, other);
    await writeFile(join(other, "remote.txt"), "remote");
    git(other, "add", "remote.txt");
    git(other, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-m", "remote");
    git(other, "push");
    expect((await ws.sync()).status).toBe("failed");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before);
});
it("persists remote deletion markers and cached metadata across repeated synchronization", async () => {
    const { bare, store, ws } = await setup();
    const spec = await store.createSpec({ ticketId: "T", title: "Deleted upstream" });
    const target = { specId: spec.specId, scope: "shared" as const };
    await ws.beginDraft(target, 1, "spec");
    await store.writeArtifact(target, "spec.md", "cached");
    expect((await ws.approve(target, { revision: 1, stageId: "spec", workflow: (await store.readFlow(target)).workflow })).status).toBe("complete");
    const other = join(root, "other");
    git(root, "clone", bare, other);
    git(other, "rm", "-r", "specs");
    git(other, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-m", "delete spec");
    git(other, "push");
    expect((await ws.sync()).missing).toContain(store.flowRelativePath(target));
    expect((await store.listSpecs()).map(s => s.specId)).toContain(spec.specId);
    expect((await store.readFlow(target)).remoteState?.missing).toBe(true);
    expect((await ws.sync()).missing).toContain(store.flowRelativePath(target));
    await ws.beginDraft(target, 2, "requirements");
    await expect(ws.approve(target, { revision: 2, stageId: "requirements", workflow: (await store.readFlow(target)).workflow })).rejects.toThrow(/missing/);
    expect(git(bare, "ls-tree", "-r", "--name-only", "main")).not.toContain("specs/");
});
it("finds the original event commit after later approvals", async () => {
    const { store, ws } = await setup();
    const spec = await store.createSpec({ ticketId: "T", title: "History" });
    const target = { specId: spec.specId, scope: "shared" as const };
    await ws.beginDraft(target, 1, "spec");
    await store.writeArtifact(target, "spec.md", "spec");
    const first = await ws.approve(target, { revision: 1, stageId: "spec", workflow: (await store.readFlow(target)).workflow, eventId: "first" });
    await ws.beginDraft(target, 2, "requirements");
    await store.writeArtifact(target, "requirements.md", "requirements");
    await ws.approve(target, { revision: 2, stageId: "requirements", workflow: (await store.readFlow(target)).workflow, eventId: "second" });
    expect((await ws.approvalHistory(target)).find(a => a.eventId === "first")?.commit).toBe(first.commit);
});
