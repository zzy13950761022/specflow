import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppCore } from '../core/app-core.js';
import { buildDashboard } from '../dashboard/server.js';
import { logger } from '../core/logger.js';
import { WorkspaceConfig } from './config.js';
import { runGit } from './git-command.js';
import * as gitCommands from './git-command.js';

let root: string, config: WorkspaceConfig, app: AppCore;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sf-preset-background-'));
  config = new WorkspaceConfig(join(root, 'home'));
  app = new AppCore({ config, runnerEnabled: false });
});
afterEach(async () => { await app.workspace.stop(); vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });
async function repository(name: string) {
  const seed = join(root, name + '-seed'), remote = join(root, name + '.git');
  await mkdir(seed);
  await runGit(seed, ['init', '-b', 'main']);
  await writeFile(join(seed, 'README.md'), name);
  await writeFile(join(seed, 'coding-repositories.json'), JSON.stringify({ schemaVersion: 1, repositories: [] }));
  await runGit(seed, ['add', '.']);
  await runGit(seed, ['-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Initial']);
  await runGit(root, ['clone', '--bare', seed, remote]);
  return remote;
}

it('returns HTTP success while initialization is blocked and does not initialize existing workspace repositories', async () => {
  const specRemote = await repository('spec'), existing = await repository('existing'), added = await repository('added');
  const center = await app.workspace.addCenter({ name: 'Team', url: specRemote, branch: 'main', rootDir: '.' });
  const initial = await app.workspace.repositoryPresets(center.remoteId);
  // This pre-existing preset deliberately has no cache; adding another repo must not initialize it.
  await runGit(config.centerCheckout(center.remoteId), ['config', 'commit.gpgsign', 'false']);
  await writeFile(join(config.centerCheckout(center.remoteId), 'coding-repositories.json'), JSON.stringify({ schemaVersion: 1, repositories: [{ name: 'existing', url: existing }] }));
  await runGit(config.centerCheckout(center.remoteId), ['add', 'coding-repositories.json']);
  await runGit(config.centerCheckout(center.remoteId), ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Existing preset']);
  await runGit(config.centerCheckout(center.remoteId), ['push', 'origin', 'main']);
  await app.workspace.syncSpecWorkspaces();
  const before = await app.workspace.repositoryPresets(center.remoteId);
  expect(before.expectedBlob).not.toBe(initial.expectedBlob);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const initialize = vi.spyOn(config, 'initializeCodingCache');
  const originalRunGit = gitCommands.runGit;
  let downloadStarted = false;
  vi.spyOn(gitCommands, 'runGit').mockImplementation(async (cwd, args, options) => {
    if (args[0] === 'clone' && args.at(-1)?.startsWith(join(config.home, 'cache', 'coding'))) {
      downloadStarted = true;
      await gate;
    }
    return originalRunGit(cwd, args, options);
  });
  const server = await buildDashboard(app, { runnerEnabled: false });
  try {
    const response = await server.inject({ method: 'POST', url: '/api/workspace/centers/' + center.remoteId + '/repositories', payload: { urls: [added], expectedBlob: before.expectedBlob, requestId: 'background' } });
    expect(response.statusCode).toBe(200);
    expect(response.json().pending).toBeNull();
    await vi.waitFor(() => expect(initialize).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(downloadStarted).toBe(true));
    const repos = (await config.read()).codingRepositories;
    expect(initialize).toHaveBeenCalledWith(repos.find(repo => repo.url === added)!.repoId);
    // A second save must also finish while the first initialization is still blocked.
    const second = await server.inject({ method: 'POST', url: '/api/workspace/centers/' + center.remoteId + '/repositories', payload: { urls: [await repository('second')], expectedBlob: response.json().expectedBlob, requestId: 'background-second' } });
    expect(second.statusCode).toBe(200);
  } finally { release(); await app.workspace.whenIdle(); await server.close(); }
  const repos = (await config.read()).codingRepositories;
  expect(repos.find(repo => repo.url === existing)!.syncStatus).toBeUndefined();
  expect(repos.filter(repo => repo.url !== existing).every(repo => repo.syncStatus === 'synced')).toBe(true);
});

it('initializes local additions and leaves saved configuration applied when initialization fails', async () => {
  const warning = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const before = await app.workspace.repositoryPresets('local');
  const available = await repository('available');
  const result = await app.workspace.addRepositoryPreset('local', { urls: [join(root, 'unavailable.git'), available], expectedBlob: before.expectedBlob, requestId: 'local-failure' });
  expect(result.pending).toBeNull();
  await app.workspace.whenIdle();
  expect((await config.read()).codingRepositories[0].syncStatus).toBe('failed');
  expect((await config.read()).codingRepositories.find(repo => repo.url === available)!.syncStatus).toBe('synced');
  expect((await app.workspace.repositoryPresets('local')).pending).toBeNull();
  expect(warning).toHaveBeenCalled();
});

it('preserves a cache shared with another workspace and skips it again on a lost-response retry', async () => {
  const codingRemote = await repository('coding'), specRemote = await repository('spec');
  const local = await app.workspace.repositoryPresets('local');
  await app.workspace.addRepositoryPreset('local', { urls: [codingRemote], expectedBlob: local.expectedBlob, requestId: 'local-cache' });
  await app.workspace.whenIdle();
  const repo = (await config.read()).codingRepositories[0];
  const cache = config.codingCheckout(repo.repoId);
  await writeFile(join(cache, 'README.md'), 'preserve this cached content');
  await rm(codingRemote, { recursive: true, force: true });
  const center = await app.workspace.addCenter({ name: 'Team', url: specRemote, branch: 'main', rootDir: '.' });
  const before = await app.workspace.repositoryPresets(center.remoteId);
  const input = { urls: [codingRemote], expectedBlob: before.expectedBlob, requestId: 'shared-cache' };
  expect((await app.workspace.addRepositoryPreset(center.remoteId, input)).pending).toBeNull();
  await app.workspace.whenIdle();
  expect((await app.workspace.addRepositoryPreset(center.remoteId, input)).pending).toBeNull();
  await app.workspace.whenIdle();
  const updated = (await config.read()).codingRepositories[0];
  expect(updated).toMatchObject({ commit: repo.commit, syncStatus: 'synced' });
  expect(updated.sources).toEqual(['local', center.remoteId]);
  expect((await runGit(cache, ['diff', '--', 'README.md']))).toContain('preserve this cached content');
});

it('does not schedule initialization when configuration publication fails', async () => {
  const remote = await repository('spec');
  const center = await app.workspace.addCenter({ name: 'Team', url: remote, branch: 'main', rootDir: '.' });
  const before = await app.workspace.repositoryPresets(center.remoteId);
  await writeFile(join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const initialize = vi.spyOn(config, 'initializeCodingCache');
  await expect(app.workspace.addRepositoryPreset(center.remoteId, { urls: [await repository('added')], expectedBlob: before.expectedBlob, requestId: 'failed-push' })).rejects.toThrow(/push/);
  await app.workspace.whenIdle();
  expect(initialize).not.toHaveBeenCalled();
  expect((await app.workspace.repositoryPresets(center.remoteId)).pending?.requestId).toBe('failed-push');
});

it('drains an in-flight preset publication and its initialization during shutdown', async () => {
  const remote = await repository('spec'), coding = await repository('coding');
  const center = await app.workspace.addCenter({ name: 'Team', url: remote, branch: 'main', rootDir: '.' });
  const before = await app.workspace.repositoryPresets(center.remoteId);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const originalSync = app.workspace.centers.syncUnlocked.bind(app.workspace.centers);
  const sync = vi.spyOn(app.workspace.centers, 'syncUnlocked').mockImplementation(async (...args) => { await gate; return originalSync(...args); });
  const saving = app.workspace.addRepositoryPreset(center.remoteId, { urls: [coding], expectedBlob: before.expectedBlob, requestId: 'shutdown' });
  let stopped = false;
  let stopping: Promise<void> | undefined;
  try {
    await vi.waitFor(() => expect(sync).toHaveBeenCalled());
    stopping = app.workspace.stop().then(() => { stopped = true; });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(stopped).toBe(false);
  } finally {
    release();
    await saving;
    await stopping;
    await app.workspace.whenIdle();
  }
  expect((await config.read()).codingRepositories[0].syncStatus).toBe('synced');
});

async function failedRepository(remoteId = 'local', name = 'failed') {
  vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const before = await app.workspace.repositoryPresets(remoteId);
  await app.workspace.addRepositoryPreset(remoteId, { urls: [join(root, name + '.git')], expectedBlob: before.expectedBlob, requestId: name });
  await app.workspace.whenIdle();
  return (await config.read()).codingRepositories.find(repo => repo.name === name)!;
}

it('retries only a failed member in the background and rejects repeated retries or deletion while initializing', async () => {
  const remote = await repository('recoverable');
  await rename(remote, remote + '.offline');
  const failed = await failedRepository('local', 'recoverable');
  const unrelated = await failedRepository('local', 'unrelated');
  await rename(remote + '.offline', remote);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const originalRunGit = gitCommands.runGit;
  vi.spyOn(gitCommands, 'runGit').mockImplementation(async (cwd, args, options) => {
    if (args[0] === 'clone' && args.at(-1) === config.codingCheckout(failed.repoId)) await gate;
    return originalRunGit(cwd, args, options);
  });
  try {
    expect(await app.workspace.retryRepositoryInitialization('local', failed.repoId)).toMatchObject({ repoId: failed.repoId, syncStatus: 'initializing' });
    await expect(app.workspace.retryRepositoryInitialization('local', failed.repoId)).rejects.toThrow(/failed/);
    const before = await app.workspace.repositoryPresets('local');
    await expect(app.workspace.removeRepositoryPreset('local', { repoId: failed.repoId, expectedBlob: before.expectedBlob, requestId: 'busy-remove' })).rejects.toThrow(/failed/);
  } finally { release(); await app.workspace.whenIdle(); }
  const repos = (await config.read()).codingRepositories;
  expect(repos.find(repo => repo.repoId === failed.repoId)!.syncStatus).toBe('synced');
  expect(repos.find(repo => repo.repoId === unrelated.repoId)!.syncStatus).toBe('failed');
  await expect(app.workspace.retryRepositoryInitialization('local', failed.repoId)).rejects.toThrow(/failed/);
  await expect(app.workspace.retryRepositoryInitialization('other', unrelated.repoId)).rejects.toThrow(/preset|member/);
});

it('removes only the failed preset from the selected remote, preserves cache/mapping/other memberships and retries a lost response', async () => {
  const remote = await repository('spec');
  const center = await app.workspace.addCenter({ name: 'Team', url: remote, branch: 'main', rootDir: '.' });
  const failed = await failedRepository(center.remoteId);
  await config.importCodingPresets('local', { schemaVersion: 1, repositories: [{ name: failed.name, url: failed.url }] });
  await mkdir(config.codingCheckout(failed.repoId), { recursive: true });
  await writeFile(join(config.codingCheckout(failed.repoId), 'keep.txt'), 'keep');
  await writeFile(join(config.home, 'registry.json'), JSON.stringify({ developmentPaths: { [failed.repoId]: '/keep/development' } }));
  const checkout = config.centerCheckout(center.remoteId);
  await writeFile(join(checkout, 'README.md'), 'staged content');
  await runGit(checkout, ['add', 'README.md']);
  const snapshot = await app.workspace.repositoryPresets(center.remoteId);
  const input = { repoId: failed.repoId, expectedBlob: snapshot.expectedBlob, requestId: 'remove-failed' };
  const result = await app.workspace.removeRepositoryPreset(center.remoteId, input);
  expect(result.repositories).toEqual([]);
  expect(result.pendingRemoval).toBeNull();
  const head = (await runGit(remote, ['rev-parse', 'main'])).trim();
  expect(JSON.parse(await runGit(remote, ['show', 'main:coding-repositories.json'])).repositories).toEqual([]);
  expect((await runGit(checkout, ['show', ':README.md'])).trim()).toBe('staged content');
  expect(await readFile(join(config.codingCheckout(failed.repoId), 'keep.txt'), 'utf8')).toBe('keep');
  expect((await config.mappings()).developmentPaths[failed.repoId]).toBe('/keep/development');
  expect((await config.read()).codingRepositories.find(repo => repo.repoId === failed.repoId)!.sources).toEqual(['local']);
  await app.workspace.removeRepositoryPreset(center.remoteId, input);
  expect((await runGit(remote, ['rev-parse', 'main'])).trim()).toBe(head);
});

it('retains a reviewed failed-preset removal after a rejected push and detects stale configuration', async () => {
  const remote = await repository('spec');
  const center = await app.workspace.addCenter({ name: 'Team', url: remote, branch: 'main', rootDir: '.' });
  const failed = await failedRepository(center.remoteId);
  const snapshot = await app.workspace.repositoryPresets(center.remoteId);
  await expect(app.workspace.removeRepositoryPreset(center.remoteId, { repoId: failed.repoId, expectedBlob: null, requestId: 'stale-remove' })).rejects.toThrow(/changed/);
  await writeFile(join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const input = { repoId: failed.repoId, expectedBlob: snapshot.expectedBlob, requestId: 'retry-remove' };
  await expect(app.workspace.removeRepositoryPreset(center.remoteId, input)).rejects.toThrow(/push/);
  const pending = await app.workspace.repositoryPresets(center.remoteId);
  expect(pending.pendingRemoval).toEqual(input);
  expect(pending.repositories).toEqual(snapshot.repositories);
  await expect(app.workspace.addRepositoryPreset(center.remoteId, { urls: [join(root, 'another.git')], expectedBlob: snapshot.expectedBlob, requestId: 'blocked-add' })).rejects.toThrow(/pending/);
  await rm(join(remote, 'hooks', 'pre-receive'));
  expect((await app.workspace.removeRepositoryPreset(center.remoteId, pending.pendingRemoval!)).repositories).toEqual([]);
});

it('rejects removing a healthy repository even if the client exposes the action', async () => {
  const remote = await repository('healthy');
  const before = await app.workspace.repositoryPresets('local');
  await app.workspace.addRepositoryPreset('local', { urls: [remote], expectedBlob: before.expectedBlob, requestId: 'healthy' });
  await app.workspace.whenIdle();
  const repo = (await config.read()).codingRepositories[0];
  const snapshot = await app.workspace.repositoryPresets('local');
  await expect(app.workspace.removeRepositoryPreset('local', { repoId: repo.repoId, expectedBlob: snapshot.expectedBlob, requestId: 'healthy-remove' })).rejects.toThrow(/failed/);
  expect((await stat(config.codingCheckout(repo.repoId))).isDirectory()).toBe(true);
});

it('returns a retry to failed status when another operation holds the coding cache lock', async () => {
  const failed = await failedRepository();
  const release = await config.locks.acquire('coding', config.codingCheckout(failed.repoId), 'held');
  try {
    await app.workspace.retryRepositoryInitialization('local', failed.repoId);
    await app.workspace.whenIdle();
    expect((await config.read()).codingRepositories[0].syncStatus).toBe('failed');
  } finally { await release(); }
});

it('cancels an unpublished removal if the repository recovers before removal is retried', async () => {
  const remote = await repository('spec');
  const center = await app.workspace.addCenter({ name: 'Team', url: remote, branch: 'main', rootDir: '.' });
  const failed = await failedRepository(center.remoteId);
  const snapshot = await app.workspace.repositoryPresets(center.remoteId);
  await writeFile(join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const input = { repoId: failed.repoId, expectedBlob: snapshot.expectedBlob, requestId: 'recovered-remove' };
  await expect(app.workspace.removeRepositoryPreset(center.remoteId, input)).rejects.toThrow(/push/);
  await config.mutate(c => { c.codingRepositories.find(repo => repo.repoId === failed.repoId)!.syncStatus = 'synced'; });
  await expect(app.workspace.removeRepositoryPreset(center.remoteId, input)).rejects.toThrow(/failed/);
  expect((await app.workspace.repositoryPresets(center.remoteId)).pendingRemoval).toBeNull();
});

it('recovers abandoned local initialization on startup while protecting a live coding lock', async () => {
  const failed = await failedRepository();
  await config.mutate(c => { c.codingRepositories.find(repo => repo.repoId === failed.repoId)!.syncStatus = 'initializing'; });
  const release = await config.locks.acquire('coding', config.codingCheckout(failed.repoId), 'live-initialization');
  try {
    await app.workspace.initialize();
    expect((await config.read()).codingRepositories[0].syncStatus).toBe('initializing');
  } finally { await release(); }
  await app.workspace.initialize();
  expect((await config.read()).codingRepositories[0].syncStatus).toBe('failed');
});
