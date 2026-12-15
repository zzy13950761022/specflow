import { mkdir, readFile, writeFile, rename, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
export async function readJson<T>(path: string, fallback: T): Promise<T> {
    try {
        return JSON.parse(await readFile(path, "utf8")) as T;
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
            return fallback;
        throw error;
    }
}
export async function atomicWrite(path: string, data: string | Buffer): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const temp = path + "." + randomUUID() + ".tmp";
    await writeFile(temp, data, { mode: 384 });
    await rename(temp, path);
}
export async function writeJson(path: string, value: unknown) {
    await atomicWrite(path, JSON.stringify(value, null, 2) + "\n");
}
export async function directories(path: string): Promise<string[]> {
    try {
        return (await readdir(path, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name);
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
            return [];
        throw error;
    }
}
export async function walkFiles(path: string): Promise<string[]> {
    let entries;
    try {
        entries = await readdir(path, { withFileTypes: true });
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
            return [];
        throw error;
    }
    const result: string[] = [];
    for (const entry of entries) {
        if (entry.name === "localData" || entry.name === ".git")
            continue;
        if (entry.isSymbolicLink())
            throw new Error("Symlinks are not publishable");
        if (entry.isDirectory())
            result.push(...(await walkFiles(join(path, entry.name))).map(p => entry.name + "/" + p));
        else
            result.push(entry.name);
    }
    return result;
}
