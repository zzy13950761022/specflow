import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceConfig } from './config.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
let root: string, bare: string, author: string, config: WorkspaceConfig, repoId: string;
const commit = (message: string) => {
  git(author, 'add', '-A');
  git(author, '-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', message);
  return git(author, 'rev-parse', 'HEAD');
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sf-coding-cache-'));
  bare = join(root, 'remote.git');
  author = join(root, 'author');
  await mkdir(bare);
  git(bare, 'init', '--bare', '--initial-branch=main');
  git(root, 'clone', bare, author);
  await writeFile(join(author, 'app.txt'), 'initial');
  await writeFile(join(author, 'obsolete.txt'), 'removed later');
  commit('initial');
  git(author, 'push', 'origin', 'main');
  config = new WorkspaceConfig(join(root, 'home'));
  const center = await config.addCenter({ name: 'Workspace', url: 'https://example.com/spec.git', branch: 'main' });
  await config.importCodingPresets(center.remoteId, { schemaVersion: 1, repositories: [{ name: 'service', url: bare }] });
  repoId = (await config.read()).codingRepositories[0].repoId;
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it('refreshes an existing cache to the latest default-branch commit', async () => {
  const initial = await config.updateCodingCache(repoId);
  await writeFile(join(author, 'app.txt'), 'updated');
  const expected = commit('update');
  git(author, 'push', 'origin', 'main');
  const updated = await config.updateCodingCache(repoId);
  expect(updated.commit).toBe(expected);
  expect(updated.commit).not.toBe(initial.commit);
  expect(await readFile(join(updated.path, 'app.txt'), 'utf8')).toBe('updated');
});

it('initializes a missing cache and skips an existing cache even when its remote is unavailable', async () => {
  await config.initializeCodingCache(repoId);
  const cache = config.codingCheckout(repoId), initial = git(cache, 'rev-parse', 'HEAD');
  await writeFile(join(cache, 'app.txt'), 'keep local content');
  await rm(bare, { recursive: true, force: true });
  await config.initializeCodingCache(repoId);
  expect(git(cache, 'rev-parse', 'HEAD')).toBe(initial);
  expect(await readFile(join(cache, 'app.txt'), 'utf8')).toBe('keep local content');
  expect((await config.read()).codingRepositories[0]).toMatchObject({ commit: initial, syncStatus: 'synced' });
});

it('keeps a coding cache lock effective when the previously missing cache directory is created', async () => {
  const path = config.codingCheckout(repoId);
  const release = await config.locks.acquire('coding', path, 'creating-cache');
  try {
    await mkdir(path, { recursive: true });
    await expect(config.locks.acquire('coding', path, 'other-process')).rejects.toThrow(/locked/);
  } finally { await release(); }
});

it('aligns a clean cache after the remote default branch history is replaced', async () => {
  await config.updateCodingCache(repoId);
  git(author, 'checkout', '--orphan', 'replacement');
  await writeFile(join(author, 'app.txt'), 'rewritten');
  await rm(join(author, 'obsolete.txt'));
  const expected = commit('replacement history');
  git(author, 'push', '--force', 'origin', 'HEAD:main');
  const updated = await config.updateCodingCache(repoId);
  expect(updated.commit).toBe(expected);
  expect(git(updated.path, 'branch', '--show-current')).toBe('main');
  expect(git(updated.path, 'rev-parse', 'origin/main')).toBe(expected);
  expect(await readFile(join(updated.path, 'app.txt'), 'utf8')).toBe('rewritten');
  await expect(readFile(join(updated.path, 'obsolete.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await config.read()).codingRepositories[0]).toMatchObject({ defaultBranch: 'main', commit: expected, syncStatus: 'synced' });
});

it('accepts divergent rewritten commits even when their file trees are identical', async () => {
  await writeFile(join(author, 'app.txt'), 'same content');
  commit('original metadata');
  git(author, 'push', 'origin', 'main');
  const cache = await config.updateCodingCache(repoId);
  git(author, '-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--amend', '-m', 'rewritten metadata');
  const expected = git(author, 'rev-parse', 'HEAD');
  git(author, 'push', '--force', 'origin', 'main');
  const updated = await config.updateCodingCache(repoId);
  expect(updated.commit).toBe(expected);
  expect(updated.commit).not.toBe(cache.commit);
  expect(git(updated.path, 'diff', cache.commit, expected)).toBe('');
  expect(git(updated.path, 'rev-list', '--left-right', '--count', `${cache.commit}...${expected}`)).toBe('1\t1');
});

it('switches an existing single-branch cache when the remote default branch changes', async () => {
  await config.updateCodingCache(repoId);
  git(author, 'checkout', '-b', 'release/next');
  await writeFile(join(author, 'app.txt'), 'new default');
  const expected = commit('new default');
  git(author, 'push', 'origin', 'release/next');
  git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/release/next');
  const updated = await config.updateCodingCache(repoId);
  expect(updated.branch).toBe('release/next');
  expect(updated.commit).toBe(expected);
  expect(git(updated.path, 'branch', '--show-current')).toBe('release/next');
  expect(git(updated.path, 'symbolic-ref', 'refs/remotes/origin/HEAD')).toBe('refs/remotes/origin/release/next');
});

it.each(['tracked', 'untracked'] as const)('protects %s local changes and identifies the failed repository', async kind => {
  expect((await config.read()).codingRepositories[0].name).toBe('remote');
  const cache = await config.updateCodingCache(repoId);
  const file = join(cache.path, kind === 'tracked' ? 'app.txt' : 'notes.txt');
  await writeFile(file, 'local changes');
  await expect(config.updateCodingCache(repoId)).rejects.toThrow(new RegExp(`remote.*${repoId}.*local changes`));
  expect(git(cache.path, 'rev-parse', 'HEAD')).toBe(cache.commit);
  expect(await readFile(file, 'utf8')).toBe('local changes');
  expect((await config.read()).codingRepositories[0].syncStatus).toBe('failed');
});
