import { runGit } from './git-command.js';

/** commit-tree needs an explicit -S; unlike git commit it does not honor commit.gpgSign. */
export async function commitWorkspaceTree(checkout: string, tree: string, parent: string, message: string): Promise<string> {
    const sign = (await runGit(checkout, ['config', '--type=bool', '--default', 'false', '--get', 'commit.gpgsign'])).trim() === 'true';
    let env: NodeJS.ProcessEnv = {};
    if (!sign) {
        // Preserve zero-configuration local workspaces, but prefer the user's identity.
        const name = (await runGit(checkout, ['config', '--default', 'Specflow', '--get', 'user.name'])).trim();
        const email = (await runGit(checkout, ['config', '--default', 'specflow@localhost', '--get', 'user.email'])).trim();
        env = {
            GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? name,
            GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? email,
            GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? name,
            GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? email,
        };
    }
    // Signed commits use native Git identity, key selection and signing programs.
    // Never retry a signing failure without -S.
    try {
        return (await runGit(checkout, ['commit-tree', ...(sign ? ['-S'] : []), tree, ...(parent ? ['-p', parent] : []), '-m', message], { env })).trim();
    } catch (error) {
        if (!sign) throw error;
        throw new Error('Git commit signing failed. Check user.name, user.email, user.signingKey, gpg.format and signing-agent access in the Workspace cache checkout, then retry the pending request. ' + (error as Error).message);
    }
}
