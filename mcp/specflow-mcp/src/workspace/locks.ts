import { mkdir, readFile, rm, realpath, readdir } from "node:fs/promises";
import { resolve, join, dirname, basename } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { workspaceHome } from "./paths.js";
import { atomicWrite } from "./io.js";
interface Owner {
    token: string;
    pid: number;
    choosing: boolean;
    ticket: number;
    operation: string;
}
export class WorkspaceLocks {
    constructor(readonly home = workspaceHome()) {
    }
    async acquire(kind: "flow" | "checkout" | "coding" | "development" | "lifecycle", identity: string, operation: string) {
        if (kind === "lifecycle") await mkdir(identity, { recursive: true });
        let canonical = identity;
        if (kind !== "flow") {
            // Resolve the nearest existing ancestor so a lock keeps the same
            // identity before and after its cache directory is created.
            let ancestor = resolve(identity);
            const suffix: string[] = [];
            for (;;) {
                try { canonical = join(await realpath(ancestor), ...suffix); break; }
                catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(ancestor) === ancestor) throw error;
                    suffix.unshift(basename(ancestor)); ancestor = dirname(ancestor);
                }
            }
        }
        const key = createHash("sha256").update(kind + ":" + canonical).digest("hex");
        const dir = join(this.home, "locks", key);
        await mkdir(dir, { recursive: true });
        const token = randomUUID();
        const ownPath = join(dir, token + "-" + process.pid + ".json");
        const owner: Owner = { token, pid: process.pid, choosing: true, ticket: 0, operation };
        await atomicWrite(ownPath, JSON.stringify(owner));
        const liveOwners = async () => {
            const owners: Owner[] = [];
            for (const file of await readdir(dir)) {
                if (!file.endsWith(".json"))
                    continue;
                const path = join(dir, file);
                let entry: Owner;
                try {
                    entry = JSON.parse(await readFile(path, "utf8"));
                }
                catch (error) {
                    if ((error as NodeJS.ErrnoException).code === "ENOENT")
                        continue;
                    throw new Error("Resource locked: unreadable owner");
                }
                let dead = false;
                try {
                    process.kill(entry.pid, 0);
                }
                catch (error) {
                    dead = (error as NodeJS.ErrnoException).code === "ESRCH";
                }
                if (dead) {
                    await rm(path, { force: true });
                    continue;
                }
                owners.push(entry);
            }
            return owners;
        };
        try {
            owner.ticket = Math.max(0, ...(await liveOwners()).map(o => o.ticket)) + 1;
            owner.choosing = false;
            await atomicWrite(ownPath, JSON.stringify(owner));
            for (;;) {
                const blocker = (await liveOwners()).find(other => other.token !== token && (other.choosing || other.ticket < owner.ticket || (other.ticket === owner.ticket && other.token < token)));
                if (!blocker) break;
                if (kind !== "lifecycle") throw new Error("Resource locked by process " + blocker.pid);
                await new Promise(resolve => setTimeout(resolve, 25));
            }
            return async () => {
                await rm(ownPath, { force: true });
            };
        }
        catch (error) {
            await rm(ownPath, { force: true });
            throw error;
        }
    }
    // Serialize lifecycle operations sharing the global repository registry.
    // A live owner has no timeout: slow publication must not discard AI output.
    async withLifecycle<T>(operation: string, fn: () => Promise<T>): Promise<T> {
        return this.withLock("lifecycle", this.home, operation, fn);
    }
    async withLock<T>(kind: "flow" | "checkout" | "coding" | "development" | "lifecycle", identity: string, operation: string, fn: () => Promise<T>): Promise<T> {
        const release = await this.acquire(kind, identity, operation);
        try {
            return await fn();
        }
        finally {
            await release();
        }
    }
}
