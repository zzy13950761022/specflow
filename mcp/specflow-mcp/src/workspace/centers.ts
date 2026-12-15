import { mkdir, stat, readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { WorkspaceConfig, type SpecCenter } from "./config.js";
import { WorkspaceStore } from "./store.js";
import { GitWorkspace } from "./git.js";
import { runGit } from "./git-command.js";
import { readJson } from "./io.js";
import { containedPath, normalizeGitUrl } from "./paths.js";
export class SpecCenterService {
    constructor(readonly config = new WorkspaceConfig()) {
    }
    async getCenter(remoteId: string) {
        const center = (await this.config.read()).centers.find(c => c.remoteId === remoteId);
        if (!center)
            throw new Error("Center not found");
        return center;
    }
    async getStore(remoteId: string) {
        if (remoteId === "local")
            return new WorkspaceStore(this.config.centerCheckout("local"));
        const c = await this.getCenter(remoteId);
        return new WorkspaceStore(this.config.centerCheckout(c.remoteId), c.rootDir);
    }
    async addCenter(input: {
        name: string;
        url: string;
        branch: string;
        rootDir?: string;
        remoteId?: string;
    }) {
        return this.config.locks.withLifecycle("add-center", async () => {
            const center = await this.config.addCenter(input);
            await this.syncUnlocked(center.remoteId);
            return this.getCenter(center.remoteId);
        });
    }
    async sync(remoteId: string) {
        return this.config.locks.withLifecycle("sync-center", () => this.syncUnlocked(remoteId));
    }
    /** Caller holds the lifecycle lock. */
    async syncUnlocked(remoteId: string, { syncCodingRepositories = true }: { syncCodingRepositories?: boolean } = {}) {
        const center = await this.getCenter(remoteId);
        const checkout = this.config.centerCheckout(remoteId);
        const store = await this.getStore(remoteId);
        try {
            let exists = true;
            try {
                await stat(join(checkout, ".git"));
            }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                    throw error;
                exists = false;
            }
            await this.config.locks.withLock("checkout", checkout, "prepare-center", async () => {
                if (!exists) {
                    await mkdir(dirname(checkout), { recursive: true });
                    await runGit(this.config.home, ["clone", "--single-branch", "--branch", center.branch, center.url, checkout]);
                } else {
                    const origin = (await runGit(checkout, ["remote", "get-url", "origin"])).trim();
                    if (normalizeGitUrl(origin) !== normalizeGitUrl(center.url)) throw new Error("Spec cache origin identity mismatch");
                    if (origin !== center.url) await runGit(checkout, ["remote", "set-url", "origin", center.url]);
                }
            });
            await store.initialize();
            const ws = new GitWorkspace(store, { remote: "origin", branch: center.branch, home: this.config.home });
            const result = await ws.sync();
            if (result.status === "failed")
                throw new Error(result.error);
            const presetsPath = await containedPath(checkout, (center.rootDir === "." ? "" : center.rootDir + "/") + "coding-repositories.json");
            const presets = await readJson<unknown>(presetsPath, { schemaVersion: 1, repositories: [] });
            await this.config.importCodingPresets(remoteId, presets);
            // Spec-only Refresh imports the catalog without downloading its code.
            if (syncCodingRepositories) {
                for (const repoId of (await this.getCenter(remoteId)).codingRepoIds)
                    await this.config.updateCodingCache(repoId);
            }
            await this.config.mutate(c => {
                c.centers.find(c => c.remoteId === remoteId)!.syncStatus = { status: "synced", at: new Date().toISOString(), commit: result.commit };
            });
            return result;
        }
        catch (error) {
            await this.config.mutate(c => {
                c.centers.find(c => c.remoteId === remoteId)!.syncStatus = { status: "failed", at: new Date().toISOString(), error: (error as Error).message };
            });
            return { status: "failed" as const, conflicts: [], missing: [], error: (error as Error).message };
        }
    }
    async removeCenter(remoteId: string) {
        return this.config.locks.withLifecycle("remove-center", async () => {
        if (remoteId === "local") throw new Error("Local workspace is reserved");
        const store = await this.getStore(remoteId);
        for (const target of await store.listFlows()) {
            const state = await store.readFlow(target);
            if (state.runtime?.status === "running") throw new Error("Workspace has an active runtime");
            if ((await store.listIntents(target)).some(intent => intent.status !== "complete")) throw new Error("Workspace has a pending approval");
        }
        const pending = await readJson<{ requestId: string } | null>(join(this.config.home, "workspace-settings", remoteId, "pending.json"), null);
        if (pending) {
            const receipt = await readJson<{ status: string } | null>(join(this.config.home, "workspace-settings", remoteId, "requests", pending.requestId + ".json"), null);
            if (!receipt || receipt.status === "prepared") throw new Error("Workspace has a pending configuration publication");
        }
        const requests = join(this.config.home, "workspace-settings", remoteId, "requests");
        const receipts = await readdir(requests).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; });
        for (const file of receipts.filter(file => file.endsWith(".json")))
            if ((await readJson<{ status: string } | null>(join(requests, file), null))?.status === "prepared") throw new Error("Workspace has a pending configuration publication");
        const templateRequests = join(this.config.home, "workspace-settings", remoteId, "template-requests");
        const templateReceipts = await readdir(templateRequests).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; });
        for (const file of templateReceipts.filter(file => file.endsWith(".json"))) {
            const receipt = await readJson<{ status: string } | null>(join(templateRequests, file), null);
            if (!receipt || !["applied", "conflict"].includes(receipt.status)) throw new Error("Workspace has a pending template publication");
        }
        const retainedSpecCache = this.config.centerCheckout(remoteId);
        const removed = await this.config.removeCenter(remoteId);
        return { ...removed, retainedCachePaths: [retainedSpecCache, ...removed.orphanRepoIds.map(repoId => this.config.codingCheckout(repoId))] };
        });
    }
    async readTemplate(remoteId: string, stage: string, fallback: string) {
        return (await this.getStore(remoteId)).readTemplate(stage, fallback);
    }
    async initializeLocal() {
        const store = await this.getStore("local");
        await new GitWorkspace(store, { home: this.config.home }).initializeLocal();
        return store;
    }
    async listSpecs(options: {
        includeHidden?: boolean;
    } = {}) {
        const result: Array<{
            remoteId: string;
            missing: boolean;
            metadata: Awaited<ReturnType<WorkspaceStore["readSpec"]>>;
        }> = [];
        const centers = (await this.config.read()).centers;
        for (const remoteId of ["local", ...centers.filter(c => options.includeHidden || c.showSpecs).map(c => c.remoteId)]) {
            const store = await this.getStore(remoteId);
            for (const metadata of await store.listSpecs())
                result.push({ remoteId, metadata, missing: (await store.readFlow({ specId: metadata.specId, scope: "shared" })).remoteState?.missing ?? false });
        }
        return result;
    }
    async findSpec(specId: string) {
        const matches = (await this.listSpecs({ includeHidden: true })).filter(item => item.metadata.specId === specId);
        if (matches.length > 1)
            throw new Error("Specification " + specId + " exists in multiple Workspaces: " + matches.map(item => item.remoteId).join(", ") + ". Remove the conflicting binding before continuing.");
        if (matches.length === 1) {
            const item = matches[0];
            return { ...item, store: await this.getStore(item.remoteId) };
        }
        throw new Error("Spec not found");
    }
}
