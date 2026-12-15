import { join, resolve } from "node:path";
import { realpath, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { RepositoryPresetsSchema } from "./preset-schema.js";
import { readJson, writeJson } from "./io.js";
import { workspaceHome, normalizeRootDir, normalizeGitUrl, safeId } from "./paths.js";
import { repositoryName } from "./repository-url.js";
import { WorkspaceLocks } from "./locks.js";
import { runGit } from "./git-command.js";
export interface SpecCenter {
    remoteId: string;
    name: string;
    url: string;
    branch: string;
    rootDir: string;
    showSpecs: boolean;
    codingRepoIds: string[];
    syncStatus?: {
        status: "idle" | "synced" | "failed";
        at?: string;
        error?: string;
        commit?: string;
    };
}
export interface CodingRepository {
    repoId: string;
    name: string;
    url: string;
    identity: string;
    sources: string[];
    defaultBranch?: string;
    commit?: string;
    syncStatus?: "synced" | "failed" | "initializing";
}
export interface RemoteConfiguration {
    schemaVersion: 1;
    centers: SpecCenter[];
    codingRepositories: CodingRepository[];
    archivedCenters?: Array<{ center: SpecCenter; repositories: CodingRepository[]; archivedAt: string }>;
}

export class WorkspaceConfig {
    readonly home: string;
    readonly locks: WorkspaceLocks;
    constructor(home = workspaceHome()) {
        this.home = resolve(home);
        this.locks = new WorkspaceLocks(this.home);
    }
    async read(): Promise<RemoteConfiguration> {
        const config = await readJson<RemoteConfiguration>(join(this.home, "remotes.json"), { schemaVersion: 1, centers: [], codingRepositories: [] });
        return { ...config, codingRepositories: config.codingRepositories.map(repo => ({ ...repo, name: repositoryName(repo.url) })), centers: config.centers.map(c => ({ ...c, rootDir: normalizeRootDir(c.rootDir), showSpecs: c.showSpecs ?? true, codingRepoIds: c.codingRepoIds ?? [] })) };
    }
    async mutate<T>(fn: (config: RemoteConfiguration) => T | Promise<T>): Promise<T> {
        return this.locks.withLock("checkout", join(this.home, "remotes.json"), "configuration", async () => {
            const config = await this.read();
            const result = await fn(config);
            await writeJson(join(this.home, "remotes.json"), config);
            return result;
        });
    }
    async addCenter(input: {
        name: string;
        url: string;
        branch: string;
        rootDir?: string;
        remoteId?: string;
    }) {
        return this.mutate(config => {
            const rootDir = normalizeRootDir(input.rootDir);
            const identity = normalizeGitUrl(input.url);
            if (config.centers.some(c => normalizeGitUrl(c.url) === identity && c.branch === input.branch && c.rootDir === rootDir))
                throw new Error("Duplicate spec center");
            if (!input.branch || input.branch.startsWith("-"))
                throw new Error("Invalid branch");
            const archived = config.archivedCenters?.find(a => normalizeGitUrl(a.center.url) === identity && a.center.branch === input.branch && a.center.rootDir === rootDir);
            if (archived) {
                const center = { ...archived.center, name: input.name, url: input.url, showSpecs: true };
                config.centers.push(center);
                for (const saved of archived.repositories) {
                    let repo = config.codingRepositories.find(r => r.identity === saved.identity);
                    if (!repo) { repo = { ...saved, sources: [] }; config.codingRepositories.push(repo); }
                    if (!repo.sources.includes(center.remoteId)) repo.sources.push(center.remoteId);
                }
                config.archivedCenters = config.archivedCenters!.filter(a => a !== archived);
                return center;
            }
            const remoteId = safeId(input.remoteId ?? randomUUID());
            if (remoteId === "local")
                throw new Error("remoteId local is reserved");
            if (config.centers.some(c => c.remoteId === remoteId) || config.archivedCenters?.some(a => a.center.remoteId === remoteId))
                throw new Error("Duplicate remoteId");
            const center: SpecCenter = { ...input, remoteId, rootDir, showSpecs: true, codingRepoIds: [] };
            config.centers.push(center);
            return center;
        });
    }
    async setShowSpecs(remoteId: string, showSpecs: boolean) {
        return this.mutate(config => {
            const center = config.centers.find(c => c.remoteId === remoteId);
            if (!center)
                throw new Error("Center not found");
            center.showSpecs = showSpecs;
            return center;
        });
    }
    async removeCenter(remoteId: string) {
        const id = safeId(remoteId);
        if (id === "local")
            throw new Error("Local workspace is reserved");
        return this.mutate(config => {
            const index = config.centers.findIndex(center => center.remoteId === id);
            if (index < 0)
                throw new Error("Center not found");
            const [center] = config.centers.splice(index, 1);
            config.archivedCenters ??= [];
            config.archivedCenters.push({ center, repositories: structuredClone(config.codingRepositories.filter(r => r.sources.includes(id))), archivedAt: new Date().toISOString() });
            for (const repo of config.codingRepositories)
                repo.sources = repo.sources.filter(source => source !== id);
            const orphanRepoIds = config.codingRepositories.filter(repo => center.codingRepoIds.includes(repo.repoId) && repo.sources.length === 0).map(repo => repo.repoId);
            // Global identities can still be referenced by local Dev workflows.
            // Empty sources remove center membership, not the repository or mapping.
            return { center, orphanRepoIds };
        });
    }
    async importCodingPresets(remoteId: string, input: unknown) {
        const presets = RepositoryPresetsSchema.parse(input ?? { schemaVersion: 1, repositories: [] });
        return this.mutate(config => {
            const center = config.centers.find(c => c.remoteId === remoteId);
            if (!center && remoteId !== "local")
                throw new Error("Center not found");
            const ids: string[] = [];
            for (const preset of presets.repositories) {
                const identity = normalizeGitUrl(preset.url);
                let repo = config.codingRepositories.find(r => r.identity === identity);
                if (!repo) {
                    repo = { repoId: "repo-" + createHash("sha256").update(identity).digest("hex").slice(0, 20), name: repositoryName(preset.url), url: preset.url, identity, sources: [] };
                    config.codingRepositories.push(repo);
                }
                if (!repo.sources.includes(remoteId))
                    repo.sources.push(remoteId);
                if (!ids.includes(repo.repoId))
                    ids.push(repo.repoId);
            }
            if (center) center.codingRepoIds = ids;
            for (const repo of config.codingRepositories)
                if (!ids.includes(repo.repoId))
                    repo.sources = repo.sources.filter(s => s !== remoteId);
            return ids;
        });
    }
    centerCheckout(remoteId: string) {
        return join(this.home, "cache", "spec", safeId(remoteId));
    }
    codingCheckout(repoId: string) {
        return join(this.home, "cache", "coding", safeId(repoId));
    }
    async mappings() {
        const registry = await readJson<{
            developmentPaths: Record<string, string>;
            repos?: unknown[];
        }>(join(this.home, "registry.json"), { developmentPaths: {} });
        return { ...registry, developmentPaths: registry.developmentPaths ?? {} };
    }
    async setDevelopmentPath(repoId: string, path: string) {
        await this.validateDevelopmentPath(repoId, path);
        return this.locks.withLock("checkout", join(this.home, "registry.json"), "mapping", async () => {
            const registry = await this.mappings();
            registry.developmentPaths[safeId(repoId)] = await realpath(path);
            await writeJson(join(this.home, "registry.json"), registry);
            return registry;
        });
    }
    async validateDevelopmentPath(repoId: string, path?: string) {
        const repo = (await this.read()).codingRepositories.find(r => r.repoId === repoId);
        if (!repo)
            throw new Error("Coding repository not found");
        const actual = path ?? (await this.mappings()).developmentPaths[repoId];
        if (!actual || !(await stat(actual)).isDirectory())
            throw new Error("Development mapping missing or invalid");
        const cwd = await realpath(actual);
        const top = (await runGit(cwd, ["rev-parse", "--show-toplevel"])).trim();
        if (await realpath(top) !== cwd)
            throw new Error("Mapping must be a repository root");
        const remote = (await runGit(cwd, ["remote", "get-url", "origin"])).trim();
        if (normalizeGitUrl(remote) !== repo.identity)
            throw new Error("Development repository identity mismatch");
        return cwd;
    }
    async updateCodingCache(repoId: string) {
        return (await this.refreshCodingCache(repoId, false))!;
    }
    async initializeCodingCache(repoId: string) {
        return this.refreshCodingCache(repoId, true);
    }
    async retryCodingCache(repoId: string) {
        return this.refreshCodingCache(repoId, false, true);
    }
    /** Called with the lifecycle lock on startup; live coding owners are retained. */
    async recoverCodingInitializations() {
        for (const repo of (await this.read()).codingRepositories.filter(repo => repo.syncStatus === 'initializing')) {
            try {
                await this.locks.withLock('coding', this.codingCheckout(repo.repoId), 'recover-initialization', () => this.mutate(c => {
                    const current = c.codingRepositories.find(entry => entry.repoId === repo.repoId);
                    if (current?.syncStatus === 'initializing') current.syncStatus = 'failed';
                }));
            } catch (error) {
                if (!(error instanceof Error) || !error.message.startsWith('Resource locked')) throw error;
            }
        }
    }
    private async refreshCodingCache(repoId: string, initializeOnly: boolean, background = initializeOnly) {
        const repo = (await this.read()).codingRepositories.find(r => r.repoId === repoId);
        if (!repo)
            throw new Error("Coding repository not found");
        const path = this.codingCheckout(repoId);
        // Background downloads do not hold the lifecycle lock. Only their brief
        // registry writes join lifecycle operations to avoid racing preset imports.
        const updateStatus = (fn: (config: RemoteConfiguration) => void) => background
            ? this.locks.withLifecycle("initialize-coding-cache-status", () => this.mutate(fn))
            : this.mutate(fn);
        return this.locks.withLock("coding", path, "update", async () => {
            try {
                if (initializeOnly) {
                    try {
                        await stat(join(path, ".git"));
                        return null;
                    } catch (error) {
                        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                    }
                }
                if (background) await updateStatus(c => { c.codingRepositories.find(r => r.repoId === repoId)!.syncStatus = 'initializing'; });
                const refs = await runGit(this.home, ["ls-remote", "--symref", repo.url, "HEAD"]);
                const branch = refs.match(/ref: refs\/heads\/(.+)\s+HEAD/)?.[1];
                if (!branch)
                    throw new Error("Cannot resolve default branch");
                try {
                    await stat(join(path, ".git"));
                }
                catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                        throw error;
                    const { mkdir } = await import("node:fs/promises");
                    await mkdir(resolve(path, ".."), { recursive: true });
                    await runGit(this.home, ["clone", "--single-branch", "--branch", branch, repo.url, path]);
                }
                if ((await runGit(path, ["status", "--porcelain"])).trim())
                    throw new Error("Coding cache has local changes");
                // Design caches mirror the default branch, including rewritten history.
                // The clean-worktree check above protects local edits; mapped Dev repos
                // are never touched by this operation. An explicit refspec also works
                // when a single-branch clone's remote changes its default branch.
                await runGit(path, ["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
                await runGit(path, ["checkout", "-B", branch, "FETCH_HEAD"]);
                await runGit(path, ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`]);
                const commit = (await runGit(path, ["rev-parse", "HEAD"])).trim();
                await updateStatus(c => {
                    const r = c.codingRepositories.find(r => r.repoId === repoId)!;
                    Object.assign(r, { defaultBranch: branch, commit, syncStatus: "synced" });
                });
                return { repoId, commit, path, branch };
            }
            catch (error) {
                await updateStatus(c => {
                    c.codingRepositories.find(r => r.repoId === repoId)!.syncStatus = "failed";
                });
                throw new Error(`Coding cache update failed for ${repo.name} (${repoId}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
            }
        });
    }
    async withCodingRead<T>(repoId: string, fn: (path: string, commit: string) => Promise<T>) {
        const path = this.codingCheckout(repoId);
        return this.locks.withLock("coding", path, "read", async () => fn(path, (await runGit(path, ["rev-parse", "HEAD"])).trim()));
    }
    async sharedContext<T>(repoIds: string[], fn: (references: Array<{
        repoId: string;
        path: string;
        commit: string;
    }>, cwd: string) => Promise<T>) {
        const references: Array<{
            repoId: string;
            path: string;
            commit: string;
        }> = [];
        const read = async (index: number): Promise<T> => index === repoIds.length ? fn(references, join(this.home, "cache")) : this.withCodingRead(repoIds[index], async (path, commit) => {
            references.push({ repoId: repoIds[index], path, commit });
            return read(index + 1);
        });
        return read(0);
    }
}
