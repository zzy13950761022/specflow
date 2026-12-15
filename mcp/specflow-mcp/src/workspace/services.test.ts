import { it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, readFile, symlink, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { WorkspaceStore, GitWorkspace, WorkspaceConfig, SpecCenterService, normalizeRootDir } from "./index.js";
let root: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sf-services-"));
});
afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});
it("normalizes repository-relative rootDir aliases and defaults to specflow", () => {
    for (const value of ["/specflow", "./specflow", "specflow"])
        expect(normalizeRootDir(value)).toBe("specflow");
    expect(normalizeRootDir()).toBe("specflow");
    expect(normalizeRootDir("/")).toBe(".");
    for (const value of ["../outside", "/../outside", "team\\specflow", "specflow\0outside"])
        expect(() => normalizeRootDir(value)).toThrow(/rootDir/);
});
it("publishes first local approval with metadata and ignore rules without pushing", async () => {
    const store = new WorkspaceStore(join(root, "local"));
    const ws = new GitWorkspace(store, { home: root });
    await ws.initializeLocal();
    const spec = await store.createSpec({ ticketId: "T-1", title: "Local" });
    const target = { specId: spec.specId, scope: "shared" as const };
    await ws.beginDraft(target, 1, "spec");
    await store.writeArtifact(target, "spec.md", "one");
    const result = await ws.approve(target, { revision: 1, stageId: "spec", workflow: (await store.readFlow(target)).workflow });
    expect(result.status).toBe("complete");
    expect(git(store.checkout, "ls-tree", "-r", "--name-only", "HEAD")).toContain("specs/" + spec.specId + "/spec.json");
    expect(git(store.checkout, "show", "HEAD:.gitignore")).toContain("localData");
});
it("rejects dev approval when approved shared dependency changed", async () => {
    const store = new WorkspaceStore(join(root, "local"));
    const ws = new GitWorkspace(store, { home: root });
    await ws.initializeLocal();
    const spec = await store.createSpec({ ticketId: "T", title: "Version" });
    const shared = { specId: spec.specId, scope: "shared" as const };
    await store.writeArtifact(shared, "requirements.md", "old");
    const sharedFlow = (await store.readFlow(shared)).workflow;
    sharedFlow.sharedVersion = "old";
    await store.saveWorkflow(shared, sharedFlow);
    await store.createDev(spec.specId, "repo", "old");
    git(store.checkout, "add", ".gitignore", "specs");
    git(store.checkout, "-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "-m", "initial");
    const dev = { specId: spec.specId, scope: "dev" as const, repoId: "repo" };
    await ws.beginDraft(dev, 1, "design");
    sharedFlow.sharedVersion = "new";
    await store.saveWorkflow(shared, sharedFlow);
    git(store.checkout, "add", "specs/" + spec.specId + "/shared/workflow.json");
    git(store.checkout, "-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "-m", "shared update");
    await expect(ws.approve(dev, { revision: 1, stageId: "design", workflow: (await store.readFlow(dev)).workflow })).rejects.toThrow(/Shared-version/);
});
it("imports center presets and reads templates from nested content", async () => {
    const bare = join(root, "remote.git");
    await mkdir(bare);
    git(bare, "init", "--bare", "--initial-branch=main");
    const author = join(root, "author");
    git(root, "clone", bare, author);
    await mkdir(join(author, "team", "prompt-templates"), { recursive: true });
    await writeFile(join(author, "team", "coding-repositories.json"), JSON.stringify({ schemaVersion: 1, repositories: [{ name: "app", url: bare }] }));
    await writeFile(join(author, "team", "prompt-templates", "spec.md"), "Center SPEC");
    git(author, "add", "team");
    git(author, "-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "-m", "presets");
    git(author, "push", "origin", "main");
    const config = new WorkspaceConfig(join(root, "home"));
    const service = new SpecCenterService(config);
    const center = await service.addCenter({ name: "Nested", url: bare, branch: "main", rootDir: "team" });
    expect((await config.read()).codingRepositories).toHaveLength(1);
    expect((await service.readTemplate(center.remoteId, "spec", "Default")).content).toBe("Center SPEC");
    await config.setShowSpecs(center.remoteId, false);
    await service.sync(center.remoteId);
    expect((await config.read()).centers[0].showSpecs).toBe(false);
});
it("removes center configuration while retaining caches for manual cleanup", async () => {
    const config = new WorkspaceConfig(join(root, "home"));
    const service = new SpecCenterService(config);
    await config.addCenter({ name: "First", url: "https://example.com/first.git", branch: "main", remoteId: "first" });
    await config.addCenter({ name: "Second", url: "https://example.com/second.git", branch: "main", remoteId: "second" });
    await config.importCodingPresets("first", { schemaVersion: 1, repositories: [
        { name: "Shared", url: "https://example.com/shared.git" },
        { name: "Orphan", url: "https://example.com/orphan.git" },
    ] });
    await config.importCodingPresets("second", { schemaVersion: 1, repositories: [
        { name: "Shared", url: "https://example.com/shared.git" },
    ] });
    const before = await config.read();
    const shared = before.codingRepositories.find(repo => repo.url === "https://example.com/shared.git")!;
    const orphan = before.codingRepositories.find(repo => repo.url === "https://example.com/orphan.git")!;
    await mkdir(config.centerCheckout("first"), { recursive: true });
    await mkdir(config.codingCheckout(shared.repoId), { recursive: true });
    await mkdir(config.codingCheckout(orphan.repoId), { recursive: true });

    const removed = await service.removeCenter("first");

    expect(removed.center.remoteId).toBe("first");
    expect(removed.orphanRepoIds).toEqual([orphan.repoId]);
    const after = await config.read();
    expect(after.centers.map(center => center.remoteId)).toEqual(["second"]);
    expect(after.codingRepositories.map(repo => ({ name: repo.name, sources: repo.sources }))).toEqual([{ name: "shared", sources: ["second"] }, { name: "orphan", sources: [] }]);
    expect(removed.retainedCachePaths).toEqual([config.centerCheckout("first"), config.codingCheckout(orphan.repoId)]);
    expect(await stat(config.centerCheckout("first"))).toBeTruthy();
    expect(await stat(config.codingCheckout(orphan.repoId))).toBeTruthy();
    expect(await stat(config.codingCheckout(shared.repoId))).toBeTruthy();
    await expect(service.removeCenter("local")).rejects.toThrow(/reserved|local/i);
    await expect(service.removeCenter("missing")).rejects.toThrow(/not found/i);
});
it("rejects artifact writes through symlink escapes", async () => {
    const store = new WorkspaceStore(join(root, "checkout"));
    await store.initialize();
    const spec = await store.createSpec({ ticketId: "T", title: "Safe" });
    const target = { specId: spec.specId, scope: "shared" as const };
    await rm(join(store.flowPath(target), "artifacts"), { recursive: true });
    await mkdir(join(root, "outside"));
    await symlink(join(root, "outside"), join(store.flowPath(target), "artifacts"));
    await expect(store.writeArtifact(target, "spec.md", "bad")).rejects.toThrow(/Symlink/);
});
it("validates coding mappings without switching branches and updates default-branch cache", async () => {
    const bare = join(root, "code.git");
    await mkdir(bare);
    git(bare, "init", "--bare", "--initial-branch=trunk");
    const author = join(root, "code");
    git(root, "clone", bare, author);
    await writeFile(join(author, "app.txt"), "code");
    git(author, "add", "app.txt");
    git(author, "-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "-m", "code");
    git(author, "push", "origin", "trunk");
    git(author, "checkout", "-b", "my-feature");
    await writeFile(join(author, "app.txt"), "user dirty");
    const config = new WorkspaceConfig(join(root, "home"));
    const center = await config.addCenter({ name: "X", url: "https://example.com/spec.git", branch: "main" });
    await config.importCodingPresets(center.remoteId, { schemaVersion: 1, repositories: [{ url: bare, name: "code" }] });
    const repo = (await config.read()).codingRepositories[0];
    await config.setDevelopmentPath(repo.repoId, author);
    expect(await config.validateDevelopmentPath(repo.repoId)).toBe(await realpath(author));
    expect(git(author, "branch", "--show-current")).toBe("my-feature");
    expect(await readFile(join(author, "app.txt"), "utf8")).toBe("user dirty");
    const cache = await config.updateCodingCache(repo.repoId);
    expect(cache.branch).toBe("trunk");
    expect(await readFile(join(cache.path, "app.txt"), "utf8")).toBe("code");
    await config.withCodingRead(repo.repoId, async () => {
        await expect(config.updateCodingCache(repo.repoId)).rejects.toThrow(/locked/);
    });
});
