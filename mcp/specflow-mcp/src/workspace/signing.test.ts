import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceConfig } from './config.js';
import { SpecCenterService } from './centers.js';
import { GitWorkspace } from './git.js';
import { PresetManagement } from './preset-management.js';

let root: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sf-signing-'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) vi.stubEnv(key, undefined);
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

async function fixture() {
  const bare = join(root, 'remote.git'), seed = join(root, 'seed');
  await mkdir(seed); git(seed, 'init', '--initial-branch=main');
  await writeFile(join(seed, 'README.md'), 'baseline'); git(seed, 'add', '.');
  git(seed, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', 'commit', '-m', 'initial');
  git(root, 'clone', '--bare', seed, bare);
  const config = new WorkspaceConfig(join(root, 'home')), centers = new SpecCenterService(config);
  const center = await centers.addCenter({ name: 'Signed workspace', url: bare, branch: 'main' });
  const store = await centers.getStore(center.remoteId), checkout = store.checkout;
  const ws = new GitWorkspace(store, { remote: 'origin', branch: 'main', home: config.home });
  const spec = await store.createSpec({ ticketId: 'SIGN-1', title: 'Signing' });
  const target = { specId: spec.specId, scope: 'shared' as const };
  await ws.beginDraft(target, 0, 'spec');
  await store.writeArtifact(target, 'spec.md', 'reviewed snapshot');
  const workflow = (await store.readFlow(target)).workflow;
  return { bare, checkout, config, centers, center, store, ws, target, workflow };
}
async function enableSigning(checkout: string) {
  const key = join(root, 'signing-key');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  const signers = join(root, 'allowed-signers');
  await writeFile(signers, 'signer@example.com ' + await readFile(key + '.pub', 'utf8'));
  git(checkout, 'config', 'user.name', 'Workspace Signer');
  git(checkout, 'config', 'user.email', 'signer@example.com');
  git(checkout, 'config', 'user.signingkey', key);
  git(checkout, 'config', 'gpg.format', 'ssh');
  git(checkout, 'config', 'commit.gpgsign', 'true');
  return signers;
}
function verify(bare: string, commit: string, signers: string) {
  expect(git(bare, 'cat-file', '-p', commit)).toContain('gpgsig -----BEGIN SSH SIGNATURE-----');
  git(bare, '-c', 'gpg.ssh.allowedSignersFile=' + signers, 'verify-commit', commit);
  expect(git(bare, 'show', '-s', '--format=%an <%ae>|%cn <%ce>', commit)).toBe('Workspace Signer <signer@example.com>|Workspace Signer <signer@example.com>');
}
it('signs approval snapshots with the configured identity and preserves unrelated staged files', async () => {
  const f = await fixture(), signers = await enableSigning(f.checkout);
  await writeFile(join(f.checkout, 'README.md'), 'staged draft'); git(f.checkout, 'add', 'README.md');
  const result = await f.ws.approve(f.target, { revision: 0, stageId: 'spec', workflow: f.workflow });
  expect(result.status).toBe('complete'); verify(f.bare, result.commit!, signers);
  expect(git(f.bare, 'show', 'main:README.md')).toBe('baseline');
  expect(git(f.checkout, 'show', ':README.md')).toBe('staged draft');
});
it('re-signs a rejected approval on retry while retaining its frozen bytes and event identity', async () => {
  const f = await fixture();
  await writeFile(join(f.bare, 'hooks/pre-receive'), '#!/bin/sh\nwhile read old new ref; do\n git cat-file commit "$new" | grep -q "^gpgsig " || exit 1\ndone\n', { mode: 0o755 });
  const failed = await f.ws.approve(f.target, { revision: 0, stageId: 'spec', workflow: f.workflow, eventId: 'signing-retry' });
  expect(failed.status).toBe('failed');
  const signers = await enableSigning(f.checkout);
  await f.store.writeArtifact(f.target, 'spec.md', 'later unapproved edit');
  const result = await f.ws.retryApproval(f.target, failed.eventId);
  expect(result.status).toBe('complete'); verify(f.bare, result.commit!, signers);
  expect(result.eventId).toBe(failed.eventId);
  expect(await f.ws.readHistory(f.target, result.commit!, 'artifacts/spec.md')).toBe('reviewed snapshot');
  expect((await f.ws.retryApproval(f.target, failed.eventId)).commit).toBe(result.commit);
});
it('fails signing without publishing unsigned content and recovers the original preset request', async () => {
  const f = await fixture(), signers = await enableSigning(f.checkout);
  const key = git(f.checkout, 'config', 'user.signingkey');
  git(f.checkout, 'config', 'user.signingkey', join(root, 'missing-key'));
  const presets = new PresetManagement(f.centers), id = f.center.remoteId;
  const input = { name: 'App', url: f.bare, requestId: 'signed-preset', expectedBlob: (await presets.snapshot(id)).expectedBlob };
  const before = git(f.bare, 'rev-parse', 'main');
  await expect(presets.add(id, input)).rejects.toThrow(/sign/i);
  expect(git(f.bare, 'rev-parse', 'main')).toBe(before);
  expect((await presets.snapshot(id)).pending).toEqual(input);
  git(f.checkout, 'config', 'user.signingkey', key);
  const result = await presets.add(id, input);
  expect(result.pending).toBeNull();
  const commit = git(f.bare, 'rev-parse', 'main'); verify(f.bare, commit, signers);
  expect(git(f.bare, 'diff-tree', '--no-commit-id', '--name-only', '-r', commit)).toBe('specflow/coding-repositories.json');
});
it('uses configured identity for unsigned commits and keeps the unconfigured local fallback', async () => {
  const f = await fixture();
  git(f.checkout, 'config', 'user.name', 'Configured Author'); git(f.checkout, 'config', 'user.email', 'author@example.com');
  const result = await f.ws.approve(f.target, { revision: 0, stageId: 'spec', workflow: f.workflow });
  expect(result.status).toBe('complete');
  expect(git(f.bare, 'show', '-s', '--format=%an <%ae>', result.commit!)).toBe('Configured Author <author@example.com>');
  expect(git(f.bare, 'cat-file', '-p', result.commit!)).not.toContain('gpgsig ');
  const config = new WorkspaceConfig(join(root, 'local')), presets = new PresetManagement(new SpecCenterService(config));
  await presets.add('local', { name: 'Local', url: 'https://example.com/local.git', requestId: 'local', expectedBlob: null });
  const store = await presets.centers.getStore('local');
  expect(git(store.checkout, 'show', '-s', '--format=%an <%ae>')).toBe('Specflow <specflow@localhost>');
});
