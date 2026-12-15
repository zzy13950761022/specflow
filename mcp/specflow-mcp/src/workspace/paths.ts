import { homedir } from "node:os";
import { resolve, relative, isAbsolute, posix } from "node:path";
import { realpath, lstat } from "node:fs/promises";
export const workspaceHome = () => resolve(process.env.SPECFLOW_HOME || resolve(homedir(), ".specflow"));
export function safeId(value: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value === "." || value === "..")
        throw new Error("Invalid workspace identifier");
    return value;
}
export function normalizeRootDir(value = "/specflow") {
    if (typeof value !== "string" || value.includes("\\") || value.split("/").includes("..") || value.includes(String.fromCharCode(0)))
        throw new Error("rootDir must remain inside checkout");
    const repositoryRelative = value.replace(/^\/+/, "");
    return posix.normalize(repositoryRelative || ".");
}
export function safeRelative(value: string): string {
    if (isAbsolute(value) || value.includes("\\") || value.split("/").some(p => p === ".." || p === ".git") || value.includes(String.fromCharCode(0)))
        throw new Error("Invalid relative path");
    return posix.normalize(value);
}
export async function containedPath(root: string, rel: string): Promise<string> {
    const base = resolve(root);
    const path = resolve(base, safeRelative(rel));
    if (relative(base, path).startsWith(".."))
        throw new Error("Path escapes root");
    let ancestor = path;
    for (;;) {
        try {
            await lstat(ancestor);
            const actual = await realpath(ancestor);
            const rootActual = await realpath(base);
            const diff = relative(rootActual, actual);
            if (diff.startsWith("..") || isAbsolute(diff))
                throw new Error("Symlink escapes root");
            break;
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                throw error;
        }
        if (ancestor === base)
            break;
        ancestor = resolve(ancestor, "..");
    }
    return path;
}
export function normalizeGitUrl(value: string): string {
    const input = value.trim();
    const scp = input.match(/^(?:[^@/]+@)?([^/:]+):(.+)$/);
    let host: string, path: string;
    if (scp && !input.includes("://")) {
        host = scp[1];
        path = scp[2];
    }
    else {
        try {
            const u = new URL(input);
            if (u.protocol === "file:")
                return "file://" + resolve(decodeURIComponent(u.pathname));
            host = u.host;
            path = u.pathname;
        }
        catch {
            return "file://" + resolve(input);
        }
    }
    return host.toLowerCase() + "/" + path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").toLowerCase();
}
