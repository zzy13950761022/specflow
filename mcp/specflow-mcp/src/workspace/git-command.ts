import { spawn } from "node:child_process";
export function runGitBuffer(cwd: string, args: string[], options: {
    env?: NodeJS.ProcessEnv;
    input?: string | Buffer;
} = {}): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const proc = spawn("git", ["-C", cwd, ...args], { env: { ...process.env, ...options.env }, stdio: ["pipe", "pipe", "pipe"] });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        proc.stdout.on("data", c => out.push(c));
        proc.stderr.on("data", c => err.push(c));
        proc.on("error", reject);
        proc.stdin.on("error", reject);
        proc.on("close", code => code === 0 ? resolve(Buffer.concat(out)) : reject(new Error("git " + args[0] + " failed: " + Buffer.concat(err).toString("utf8").trim())));
        proc.stdin.end(options.input);
    });
}
export async function runGit(cwd: string, args: string[], options: {
    env?: NodeJS.ProcessEnv;
    input?: string | Buffer;
} = {}) {
    return (await runGitBuffer(cwd, args, options)).toString("utf8");
}
