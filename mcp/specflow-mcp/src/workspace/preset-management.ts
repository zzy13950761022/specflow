import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SpecCenterService } from "./centers.js";
import { GitWorkspace } from "./git.js";
import { commitWorkspaceTree } from "./git-commit.js";
import { readJson, writeJson } from "./io.js";
import { containedPath, normalizeGitUrl, safeId } from "./paths.js";

import { RepositoryPresetsSchema, AddPresetRepoSchema, RemovePresetRepoSchema, PresetRequestIdSchema, presetAdditions, type AddPresetRepo, type RemovePresetRepo } from "./preset-schema.js";
export { AddPresetRepoSchema, type AddPresetRepo } from "./preset-schema.js";
export interface PresetSnapshot { remoteId: string; path: string; commit: string | null; expectedBlob: string | null; repositories: Array<{ name: string; url: string }>; pending: AddPresetRepo | null; pendingRemoval?: RemovePresetRepo | null }
interface Receipt { input: AddPresetRepo | RemovePresetRepo; kind?: 'add' | 'remove'; previousContent?: string; path: string; content: string; status: "prepared" | "applied" | "conflict"; commit?: string }

/** Immutable configuration requests, independent of workflow approval intents. */
export class PresetManagement {
    constructor(readonly centers: SpecCenterService) {}
    private directory(id: string) { return join(this.centers.config.home, "workspace-settings", safeId(id)); }
    private receiptPath(id: string, requestId: string) { return join(this.directory(id), "requests", PresetRequestIdSchema.parse(requestId) + ".json"); }
    private async pending(id: string): Promise<Receipt | null> {
        // Scan receipts as well as the pointer: a process may die between their writes.
        const dir = join(this.directory(id), "requests");
        const files = await readdir(dir).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; });
        for (const file of files.filter(file => file.endsWith(".json"))) {
            const receipt = await readJson<Receipt | null>(join(dir, file), null);
            if (receipt?.status === "prepared") return receipt;
        }
        return null;
    }
    private async context(id: string) {
        const store = id === "local" ? await this.centers.initializeLocal() : await this.centers.getStore(id);
        const center = id === "local" ? null : await this.centers.getCenter(id);
        const git = new GitWorkspace(store, { home: this.centers.config.home, ...(center ? { remote: "origin", branch: center.branch } : {}) });
        const path = (store.rootDir === "." ? "" : store.rootDir + "/") + "coding-repositories.json";
        await containedPath(store.checkout, path);
        return { store, git, path };
    }
    private async snapshotUnlocked(id: string): Promise<PresetSnapshot> {
        const { store, git, path } = await this.context(id), commit = await git.head();
        const pending = await this.pending(id);
        if (pending) {
            if (pending.kind === 'remove') {
                const input = RemovePresetRepoSchema.parse(pending.input);
                const previous = RepositoryPresetsSchema.parse(JSON.parse(pending.previousContent!));
                const frozen = RepositoryPresetsSchema.parse(JSON.parse(pending.content));
                const repo = (await this.centers.config.read()).codingRepositories.find(repo => repo.repoId === input.repoId);
                const expected = previous.repositories.filter(entry => normalizeGitUrl(entry.url) !== repo?.identity);
                if (!repo || pending.path !== path || expected.length !== previous.repositories.length - 1 || JSON.stringify(expected) !== JSON.stringify(frozen.repositories)) throw new Error('Pending configuration request is inconsistent');
                return { remoteId: id, path, commit: commit || null, expectedBlob: input.expectedBlob, repositories: previous.repositories, pending: null, pendingRemoval: input };
            }
            // Integration can stop after writing the worktree but before HEAD.
            // Recover the immutable reviewed request before comparing those views.
            const input = AddPresetRepoSchema.parse(pending.input);
            const frozen = RepositoryPresetsSchema.parse(JSON.parse(pending.content));
            const additions = presetAdditions(input);
            if (pending.path !== path || JSON.stringify(frozen.repositories.slice(-additions.length)) !== JSON.stringify(additions)) throw new Error("Pending configuration request is inconsistent");
            return { remoteId: id, path, commit: commit || null, expectedBlob: input.expectedBlob, repositories: frozen.repositories.slice(0, -additions.length), pending: input };
        }
        const expectedBlob = (await git.blobs(commit, path))[path] ?? null;
        const raw = expectedBlob ? await git.git(["cat-file", "blob", expectedBlob]) : null;
        const preset = RepositoryPresetsSchema.parse(raw === null ? { schemaVersion: 1, repositories: [] } : JSON.parse(raw));
        let working: string | null = null;
        try { working = await readFile(await containedPath(store.checkout, path), "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        if (working !== null) RepositoryPresetsSchema.parse(JSON.parse(working));
        const workingBlob = working === null ? null : (await git.git(["hash-object", "--stdin"], { input: working })).trim();
        if (workingBlob !== expectedBlob) throw new Error("Preset file has local changes; resolve or commit them before adding repositories");
        return { remoteId: id, path, commit: commit || null, expectedBlob, repositories: preset.repositories, pending: null, pendingRemoval: null };
    }
    async snapshot(id: string) { return this.centers.config.locks.withLifecycle("preset-snapshot", () => this.snapshotUnlocked(id)); }
    async pendingRemoval(id: string): Promise<RemovePresetRepo | null> {
        const pending = await this.pending(id);
        return pending?.kind === 'remove' ? RemovePresetRepoSchema.parse(pending.input) : null;
    }
    async add(id: string, input: AddPresetRepo): Promise<PresetSnapshot> {
        const data = AddPresetRepoSchema.parse(input);
        return this.change(id, data, 'add');
    }
    async remove(id: string, input: RemovePresetRepo): Promise<PresetSnapshot> {
        return this.change(id, RemovePresetRepoSchema.parse(input), 'remove');
    }
    private async failedMember(id: string, repoId: string) {
        const repo = (await this.centers.config.read()).codingRepositories.find(repo => repo.repoId === repoId && repo.sources.includes(id));
        if (!repo) throw new Error('Repository is not a member of this workspace preset');
        if (repo.syncStatus !== 'failed') throw new Error('Only failed repositories can be removed');
        return repo;
    }
    private async change(id: string, data: AddPresetRepo | RemovePresetRepo, kind: 'add' | 'remove'): Promise<PresetSnapshot> {
        return this.centers.config.locks.withLifecycle("add-repository-preset", async () => {
            const { store, git, path } = await this.context(id), receiptPath = this.receiptPath(id, data.requestId);
            let receipt = await readJson<Receipt | null>(receiptPath, null);
            if (receipt && ((receipt.kind ?? 'add') !== kind || JSON.stringify(receipt.input) !== JSON.stringify(data))) throw new Error("Configuration request payload changed; retry the original request");
            if (receipt?.status === "conflict") throw new Error("Configuration changed; Sync and submit a newly reviewed request");
            if (receipt?.status === "applied") return this.snapshotUnlocked(id);
            const pending = await this.pending(id);
            if (pending && pending.input.requestId !== data.requestId) throw new Error("Retry the pending configuration request first");
            if (!receipt) {
                const snapshot = await this.snapshotUnlocked(id);
                if (snapshot.expectedBlob !== data.expectedBlob) throw new Error("Configuration changed; Sync before adding this repository");
                let repositories = snapshot.repositories;
                if (kind === 'remove') {
                    const repo = await this.failedMember(id, (data as RemovePresetRepo).repoId);
                    repositories = repositories.filter(entry => normalizeGitUrl(entry.url) !== repo.identity);
                    if (repositories.length === snapshot.repositories.length) throw new Error('Repository is not in this workspace preset');
                } else {
                    const additions = presetAdditions(data as AddPresetRepo);
                    const existing = new Set(snapshot.repositories.map(repo => normalizeGitUrl(repo.url)));
                    if (additions.some(repo => existing.has(normalizeGitUrl(repo.url)))) throw new Error("Repository is already in this workspace preset");
                    repositories = [...repositories, ...additions];
                }
                const preset = RepositoryPresetsSchema.parse({ schemaVersion: 1, repositories });
                receipt = { input: data, kind, previousContent: JSON.stringify({ schemaVersion: 1, repositories: snapshot.repositories }), path, content: JSON.stringify(preset, null, 2) + "\n", status: "prepared" };
                await writeJson(receiptPath, receipt);
            }
            await writeJson(join(this.directory(id), "pending.json"), { requestId: data.requestId });
            const frozen = receipt;
            await this.centers.config.locks.withLock("checkout", store.checkout, "publish-preset", async () => {
                const head = await git.fetch();
                let published = false;
                if (frozen.commit && head) {
                    try { await git.git(["merge-base", "--is-ancestor", frozen.commit, head]); published = true; } catch { /* retry failed publication */ }
                }
                if (!published) {
                    if (kind === 'remove') {
                        try { await this.failedMember(id, (data as RemovePresetRepo).repoId); }
                        catch (error) {
                            frozen.status = 'conflict'; await writeJson(receiptPath, frozen); await writeJson(join(this.directory(id), 'pending.json'), null);
                            throw error;
                        }
                    }
                    const actual = (await git.blobs(head, path))[path] ?? null;
                    if (actual !== data.expectedBlob) {
                        frozen.status = "conflict"; await writeJson(receiptPath, frozen); await writeJson(join(this.directory(id), "pending.json"), null);
                        throw new Error("Configuration changed remotely; Sync and submit a newly reviewed request");
                    }
                    const temporary = await mkdtemp(join(tmpdir(), "specflow-preset-"));
                    try {
                        const env = { GIT_INDEX_FILE: join(temporary, "index") };
                        await git.git(head ? ["read-tree", head] : ["read-tree", "--empty"], { env });
                        const blob = (await git.git(["hash-object", "-w", "--stdin"], { input: frozen.content })).trim();
                        await git.git(["update-index", "--add", "--cacheinfo", "100644", blob, path], { env });
                        const tree = (await git.git(["write-tree"], { env })).trim();
                        const description = kind === 'remove' ? 'Remove failed repository ' + (data as RemovePresetRepo).repoId : 'Add repositories ' + presetAdditions(data as AddPresetRepo).map(repo => repo.name).join(', ');
                        frozen.commit = await commitWorkspaceTree(store.checkout, tree, head, description + "\n\nSpecflow-Preset-Request: " + data.requestId);
                        await writeJson(receiptPath, frozen);
                        if (git.remote) await git.git(["push", git.remote, frozen.commit + ":refs/heads/" + git.branch]);
                    } finally { await rm(temporary, { recursive: true, force: true }); }
                }
                // Integration preserves dirty index/worktree files and localData.
                // Protect all workflow paths; the normal sync below owns their reconciliation.
                if (!git.remote) await git.integrate(published ? head : frozen.commit!, (await store.listFlows()).map(target => store.flowRelativePath(target)));
            });
            if (id !== "local") {
                const result = await this.centers.syncUnlocked(id, { syncCodingRepositories: false });
                if (result.status === "failed") throw new Error(result.error);
            } else {
                await this.centers.config.importCodingPresets(id, JSON.parse(frozen.content));
            }
            frozen.status = "applied"; await writeJson(receiptPath, frozen); await writeJson(join(this.directory(id), "pending.json"), null);
            return this.snapshotUnlocked(id);
        });
    }
}
