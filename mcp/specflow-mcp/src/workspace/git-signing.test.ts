import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitWorkspace, WorkspaceStore } from "./index.js";

let root: string;
let globalConfig: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
const config = (key: string, value: string) => git(root, "config", "--file", globalConfig, key, value);
beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sf-signing-"));
    globalConfig = join(root, "gitconfig");
    await writeFile(globalConfig, "");
    vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) vi.stubEnv(key, undefined);
    config("user.name", "Global Reviewer");
    config("user.email", "reviewer@example.com");
});
afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
});
async function setup() {
    const bare = join(root, "remote.git");
    await mkdir(bare);
    git(bare, "init", "--bare", "--initial-branch=main");
    const checkout = join(root, "checkout");
    git(root, "clone", bare, checkout);
    await writeFile(join(checkout, "README.md"), "baseline");
    git(checkout, "add", "README.md");
    git(checkout, "commit", "-m", "baseline");
    git(checkout, "push", "origin", "main");
    const store = new WorkspaceStore(checkout);
    await store.initialize();
    const spec = await store.createSpec({ ticketId: "SIGN-1", title: "Signed approval" });
    const target = { specId: spec.specId, scope: "shared" as const };
    const ws = new GitWorkspace(store, { remote: "origin", branch: "main", home: root });
    await ws.beginDraft(target, 1, "spec");
    await store.writeArtifact(target, "spec.md", "approved specification");
    return { bare, checkout, store, target, ws };
}
async function signingKey() {
    const key = join(root, "signing-key");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], { stdio: "pipe" });
    const allowed = join(root, "allowed-signers");
    await writeFile(allowed, "reviewer@example.com " + await readFile(key + ".pub", "utf8"));
    config("gpg.format", "ssh");
    config("user.signingkey", key + ".pub");
    config("gpg.ssh.allowedSignersFile", allowed);
}
it("approval uses global Git identity when signing is not configured", async () => {
    const { bare, store, target, ws } = await setup();
    const result = await ws.approve(target, { revision: 1, stageId: "spec", workflow: (await store.readFlow(target)).workflow });
    expect(result.status).toBe("complete");
    expect(git(bare, "show", "-s", "--format=%an <%ae>%n%cn <%ce>", "main")).toBe("Global Reviewer <reviewer@example.com>\nGlobal Reviewer <reviewer@example.com>");
    expect(git(bare, "cat-file", "-p", "main")).not.toContain("gpgsig");
});
it("repository identity and disabled signing override global configuration", async () => {
    const { bare, checkout, store, target, ws } = await setup();
    config("commit.gpgsign", "true");
    config("gpg.format", "ssh");
    config("user.signingkey", join(root, "missing-key"));
    git(checkout, "config", "user.name", "Repository Reviewer");
    git(checkout, "config", "user.email", "repository@example.com");
    git(checkout, "config", "commit.gpgsign", "false");
    const result = await ws.approve(target, { revision: 1, stageId: "spec", workflow: (await store.readFlow(target)).workflow });
    expect(result.status).toBe("complete");
    expect(git(bare, "show", "-s", "--format=%an <%ae>%n%cn <%ce>", "main")).toBe("Repository Reviewer <repository@example.com>\nRepository Reviewer <repository@example.com>");
    expect(git(bare, "cat-file", "-p", "main")).not.toContain("gpgsig");
});
it("retry rebuilds a rejected unsigned approval with a verifiable global SSH signature", async () => {
    const { bare, checkout, store, target, ws } = await setup();
    await signingKey();
    const hook = join(bare, "hooks", "pre-receive");
    await writeFile(hook, "#!/bin/sh\nwhile read old new ref; do\n  git verify-commit \"$new\" || exit 1\ndone\n");
    await chmod(hook, 0o755);
    const before = git(checkout, "rev-parse", "HEAD");
    await writeFile(join(checkout, "user.txt"), "unrelated staged content");
    git(checkout, "add", "user.txt");
    const staged = git(checkout, "ls-files", "--stage", "user.txt");
    const failed = await ws.approve(target, { revision: 1, stageId: "spec", workflow: (await store.readFlow(target)).workflow });
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("git push failed");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before);
    config("commit.gpgsign", "true");
    const retried = await ws.retryApproval(target, failed.eventId);
    expect(retried.status).toBe("complete");
    expect(retried.commit).not.toBe(failed.commit);
    expect(git(bare, "cat-file", "-p", "main")).toContain("gpgsig -----BEGIN SSH SIGNATURE-----");
    git(bare, "verify-commit", "main");
    expect(git(bare, "show", "-s", "--format=%cn <%ce>", "main")).toBe("Global Reviewer <reviewer@example.com>");
    expect(git(bare, "ls-tree", "-r", "--name-only", "main")).not.toContain("user.txt");
    expect(git(checkout, "ls-files", "--stage", "user.txt")).toBe(staged);
});
it("a signing failure leaves approval pending without publishing an unsigned fallback", async () => {
    const { bare, checkout, store, target, ws } = await setup();
    const before = git(checkout, "rev-parse", "HEAD");
    config("commit.gpgsign", "true");
    config("gpg.format", "ssh");
    config("user.signingkey", join(root, "missing-key"));
    const result = await ws.approve(target, { revision: 1, stageId: "spec", workflow: (await store.readFlow(target)).workflow });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("git commit-tree failed");
    expect(git(bare, "rev-parse", "main")).toBe(before);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before);
});
