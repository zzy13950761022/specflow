import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { WorkspaceConfig } from './config.js';
import { SpecCenterService } from './centers.js';
import { PresetManagement } from './preset-management.js';
import { WorkspaceLocks } from './locks.js';
import { noMaterialBusinessContext } from '../test-support/business-context.js';
import { parseReferences } from '../business-context/references.js';
let root: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'sf-management-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const bare = join(root, 'remote.git'), author = join(root, 'author'); await mkdir(bare); git(bare, 'init', '--bare', '--initial-branch=main'); git(root, 'clone', bare, author);
  await mkdir(join(author, 'team')); await writeFile(join(author, 'team/coding-repositories.json'), JSON.stringify({ schemaVersion: 1, repositories: [] })); await writeFile(join(author, 'README.md'), 'baseline');
  git(author, 'add', '.'); git(author, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-m', 'initial'); git(author, 'push', 'origin', 'main');
  const config = new WorkspaceConfig(join(root, 'home')), centers = new SpecCenterService(config); const center = await centers.addCenter({ name: 'Team', url: bare, branch: 'main', rootDir: 'team' });
  return { bare, author, config, centers, center, presets: new PresetManagement(centers), checkout: config.centerCheckout(center.remoteId) };
}
it('archives identity and restores its cache, memberships and mappings', async () => {
  const f = await fixture(); await f.config.importCodingPresets(f.center.remoteId, { schemaVersion: 1, repositories: [{ name: 'App', url: 'https://example.com/app.git' }] });
  const repo = (await f.config.read()).codingRepositories[0]; await writeFile(join(f.config.home, 'registry.json'), JSON.stringify({ developmentPaths: { [repo.repoId]: '/kept/path' } }));
  await writeFile(join(f.checkout, 'draft.txt'), 'keep'); await f.centers.removeCenter(f.center.remoteId);
  const restored = await f.config.addCenter({ name: 'Restored', url: f.bare, branch: 'main', rootDir: '/team' });
  expect(restored.remoteId).toBe(f.center.remoteId); expect(restored.codingRepoIds).toContain(repo.repoId); expect(await readFile(join(f.checkout, 'draft.txt'), 'utf8')).toBe('keep'); expect((await f.config.mappings()).developmentPaths[repo.repoId]).toBe('/kept/path');
});
it('derives one catalog name across remotes without changing repository IDs or mappings', async () => {
  const f = await fixture();
  await f.config.importCodingPresets('local', { schemaVersion: 1, repositories: [{ name: 'My alias', url: 'https://example.com/team/Billing.git' }] });
  const original = (await f.config.read()).codingRepositories[0];
  await writeFile(join(f.config.home, 'registry.json'), JSON.stringify({ developmentPaths: { [original.repoId]: '/keep/path' } }));
  await f.config.importCodingPresets(f.center.remoteId, { schemaVersion: 1, repositories: [{ name: 'Other alias', url: 'git@example.com:team/billing.git' }] });
  const repos = (await f.config.read()).codingRepositories;
  expect(repos).toHaveLength(1); expect(repos[0].name).toBe('billing'); expect(repos[0].repoId).toBe(original.repoId);
  expect(repos[0].sources).toEqual(['local', f.center.remoteId]);
  expect((await f.config.mappings()).developmentPaths[original.repoId]).toBe('/keep/path');
});
it('publishes only presets, preserves staged files, and retries a lost response', async () => {
  const f = await fixture(), id = f.center.remoteId, snapshot = await f.presets.snapshot(id);
  await writeFile(join(f.checkout, 'README.md'), 'staged'); git(f.checkout, 'add', 'README.md'); await writeFile(join(f.checkout, 'draft.txt'), 'draft');
  const input = { name: 'App', url: f.bare, expectedBlob: snapshot.expectedBlob, requestId: 'one' };
  const result = await f.presets.add(id, input); expect(result.repositories).toHaveLength(1); expect(result.pending).toBeNull();
  expect(git(f.bare, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'main')).toBe('team/coding-repositories.json'); expect(git(f.checkout, 'show', ':README.md')).toBe('staged'); expect(await readFile(join(f.checkout, 'draft.txt'), 'utf8')).toBe('draft');
  const head = git(f.bare, 'rev-parse', 'main'); await new PresetManagement(new SpecCenterService(new WorkspaceConfig(f.config.home))).add(id, input); expect(git(f.bare, 'rev-parse', 'main')).toBe(head);
  await expect(f.presets.add(id, { ...input, name: 'Changed' })).rejects.toThrow(/payload changed/);
  await expect(f.presets.add(id, { ...input, url: f.bare + '/' , expectedBlob: result.expectedBlob, requestId: 'duplicate' })).rejects.toThrow(/already/);
});
it('acknowledges preset publication without refreshing any coding cache', async () => {
  const f = await fixture(), id = f.center.remoteId;
  const update = vi.spyOn(f.config, 'updateCodingCache').mockRejectedValue(new Error('Coding remote unavailable'));
  try {
    const result = await f.presets.add(id, { name: 'App', url: f.bare, expectedBlob: (await f.presets.snapshot(id)).expectedBlob, requestId: 'config-only' });
    expect(result.pending).toBeNull();
    expect(result.repositories).toHaveLength(1);
    expect(update).not.toHaveBeenCalled();
    expect((await f.centers.getCenter(id)).syncStatus?.status).toBe('synced');
  } finally { update.mockRestore(); }
});
it('publishes a batch in one commit, preserves existing entries and retries without duplication', async () => {
  const f = await fixture(), id = f.center.remoteId;
  for (const name of ['existing', 'billing', 'orders']) git(root, 'clone', '--bare', f.bare, join(root, name + '.git'));
  await f.presets.add(id, { name: 'Existing alias', url: join(root, 'existing.git'), expectedBlob: (await f.presets.snapshot(id)).expectedBlob, requestId: 'existing' });
  const before = git(f.bare, 'rev-parse', 'main');
  const input = { urls: [join(root, 'billing.git'), join(root, 'orders.git')], expectedBlob: (await f.presets.snapshot(id)).expectedBlob, requestId: 'batch' };
  const result = await f.presets.add(id, input);
  expect(result.repositories).toEqual([{ name: 'Existing alias', url: join(root, 'existing.git') }, { name: 'billing', url: input.urls[0] }, { name: 'orders', url: input.urls[1] }]);
  expect(git(f.bare, 'rev-list', '--count', before + '..main')).toBe('1');
  const head = git(f.bare, 'rev-parse', 'main');
  await f.presets.add(id, input); expect(git(f.bare, 'rev-parse', 'main')).toBe(head);
  await expect(f.presets.add(id, { ...input, urls: ['https://example.com/team/new.git', input.urls[0]], expectedBlob: result.expectedBlob, requestId: 'duplicate-batch' })).rejects.toThrow(/already/);
  expect(git(f.bare, 'rev-parse', 'main')).toBe(head);
}, 15000); // Multiple real Git clones/publications can exceed 5 seconds under the full suite.
it('retains the entire failed batch across restart and validates normalized duplicates', async () => {
  const f = await fixture(), id = f.center.remoteId;
  for (const name of ['billing', 'orders']) git(root, 'clone', '--bare', f.bare, join(root, name + '.git'));
  const input = { urls: [join(root, 'billing.git'), join(root, 'orders.git')], expectedBlob: (await f.presets.snapshot(id)).expectedBlob, requestId: 'batch-retry' };
  await expect(f.presets.add(id, { ...input, urls: [input.urls[0], input.urls[0] + '/'] })).rejects.toThrow(/Duplicate/);
  await writeFile(join(f.bare, 'hooks/pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await expect(f.presets.add(id, input)).rejects.toThrow(/push/);
  const reopened = new PresetManagement(new SpecCenterService(new WorkspaceConfig(f.config.home)));
  const pending = await reopened.snapshot(id); expect(pending.pending).toEqual(input); expect(pending.repositories).toEqual([]);
  await rm(join(f.bare, 'hooks/pre-receive'));
  expect((await reopened.add(id, input)).repositories.map(repo => repo.name)).toEqual(['billing', 'orders']);
});
it('freezes failed pushes across restart and blocks removal until retry succeeds', async () => {
  const f = await fixture(), id = f.center.remoteId; await writeFile(join(f.bare, 'hooks/pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const input = { name: 'App', url: f.bare, expectedBlob: (await f.presets.snapshot(id)).expectedBlob, requestId: 'retry' };
  await expect(f.presets.add(id, input)).rejects.toThrow(/push/); const reopened = new PresetManagement(new SpecCenterService(new WorkspaceConfig(f.config.home))); expect((await reopened.snapshot(id)).pending).toEqual(input); await expect(f.centers.removeCenter(id)).rejects.toThrow(/pending/i);
  await rm(join(f.bare, 'hooks/pre-receive')); expect((await reopened.add(id, input)).repositories).toHaveLength(1);
});
it('rejects remote preset changes against exact expected blob', async () => {
  const f = await fixture(), id = f.center.remoteId, snapshot = await f.presets.snapshot(id);
  await writeFile(join(f.author, 'team/coding-repositories.json'), JSON.stringify({ schemaVersion: 1, repositories: [{ name: 'Other', url: 'https://example.com/other' }] })); git(f.author, 'add', '.'); git(f.author, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-m', 'other'); git(f.author, 'push', 'origin', 'main');
  await expect(f.presets.add(id, { name: 'App', url: 'https://example.com/app', expectedBlob: snapshot.expectedBlob, requestId: 'stale' })).rejects.toThrow(/changed/); expect(git(f.bare, 'show', 'main:team/coding-repositories.json')).toContain('Other'); expect((await f.presets.snapshot(id)).pending).toBeNull();
});
it('supports local presets and rejects malformed working configuration', async () => {
  const config = new WorkspaceConfig(join(root, 'local-home')), centers = new SpecCenterService(config), presets = new PresetManagement(centers); const before = await presets.snapshot('local');
  expect((await presets.add('local', { name: 'App', url: 'ssh://git@example.com/app.git', expectedBlob: before.expectedBlob, requestId: 'local' })).repositories).toHaveLength(1); expect((await config.read()).codingRepositories[0].sources).toContain('local');
  const f = await fixture(); await writeFile(join(f.checkout, 'team/coding-repositories.json'), '{bad'); await expect(f.presets.snapshot(f.center.remoteId)).rejects.toThrow();
});
it('blocks active runtime and waits lifecycle contention but retains fail-fast resource locks', async () => {
  const f = await fixture(), store = await f.centers.getStore(f.center.remoteId), spec = await store.createSpec({ ticketId: 'T', title: 'Active' }); await store.saveRuntime({ specId: spec.specId, scope: 'shared' }, { status: 'running', claims: {} }); await expect(f.centers.removeCenter(f.center.remoteId)).rejects.toThrow(/active/i);
  const locks = new WorkspaceLocks(f.config.home), release = await locks.acquire('lifecycle', f.config.home, 'holder'); let entered = false; const waiting = locks.withLifecycle('waiter', async () => { entered = true; }); await new Promise(resolve => setTimeout(resolve, 100)); expect(entered).toBe(false); await release(); await waiting; expect(entered).toBe(true);
  const free = await locks.acquire('flow', 'test', 'first'); await expect(locks.acquire('flow', 'test', 'second')).rejects.toThrow(/locked/); await free();
});
it('recovers the durable request when its pending pointer was not written and detects an already pushed commit', async () => {
  const f = await fixture(), id = f.center.remoteId; await writeFile(join(f.bare, 'hooks/pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const input = { name: 'App', url: f.bare, expectedBlob: (await f.presets.snapshot(id)).expectedBlob, requestId: 'crash' };
  await expect(f.presets.add(id, input)).rejects.toThrow(/push/);
  const directory = join(f.config.home, 'workspace-settings', id); await rm(join(directory, 'pending.json'));
  expect((await f.presets.snapshot(id)).pending).toEqual(input); await expect(f.centers.removeCenter(id)).rejects.toThrow(/pending/i);
  const receipt = JSON.parse(await readFile(join(directory, 'requests/crash.json'), 'utf8'));
  await rm(join(f.bare, 'hooks/pre-receive')); git(f.checkout, 'push', 'origin', receipt.commit + ':refs/heads/main');
  expect((await new PresetManagement(new SpecCenterService(new WorkspaceConfig(f.config.home))).add(id, input)).pending).toBeNull(); expect(git(f.bare, 'rev-parse', 'main')).toBe(receipt.commit);
});
it('preserves draft bytes and integrates unrelated upstream changes when publishing a preset', async () => {
  const f = await fixture(), id = f.center.remoteId, store = await f.centers.getStore(id);
  const spec = await store.createSpec({ ticketId: 'Draft', title: 'Draft' }), target = { specId: spec.specId, scope: 'shared' as const };
  const draft = { revision: 0, currentStageId: 'spec' as const, baseCommit: git(f.checkout, 'rev-parse', 'HEAD'), baseBlobs: {}, changedStages: {} }; await store.saveDraft(target, draft); await store.writeArtifact(target, 'spec.md', 'private draft');
  const before = await store.readFlow(target), input = { name: 'App', url: f.bare, expectedBlob: (await f.presets.snapshot(id)).expectedBlob, requestId: 'draft' };
  await writeFile(join(f.author, 'README.md'), 'remote update'); git(f.author, 'add', '.'); git(f.author, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-m', 'unrelated'); git(f.author, 'push', 'origin', 'main');
  await f.presets.add(id, input); expect(await readFile(join(f.checkout, 'README.md'), 'utf8')).toBe('remote update'); expect((await store.readFlow(target)).draft).toEqual(before.draft); expect(await readFile(join(store.flowPath(target), 'artifacts/spec.md'), 'utf8')).toBe('private draft'); expect(git(f.bare, 'ls-tree', '-r', '--name-only', 'main')).not.toMatch(/specs\/|localData/);
});
it('rejects invalid input and duplicate normalized identities before publication', async () => {
  const f = await fixture(), id = f.center.remoteId, expectedBlob = (await f.presets.snapshot(id)).expectedBlob;
  for (const url of ['not a url', '-option', 'ftp://example.com/app', 'https://example.com/app?token=secret']) await expect(f.presets.add(id, { name: 'App', url, expectedBlob, requestId: 'invalid' })).rejects.toThrow();
  await expect(f.config.importCodingPresets(id, { schemaVersion: 1, repositories: [{ name: 'App', url: 'https://example.com/team/app.git' }, { name: 'Same', url: 'git@example.com:team/app.git' }] })).rejects.toThrow(/Duplicate/);
});
it('keeps ordinary review drafts removable but blocks unfinished approval publication', async () => {
  const f = await fixture(), store = await f.centers.getStore(f.center.remoteId), spec = await store.createSpec({ ticketId: 'Review', title: 'Review' }), target = { specId: spec.specId, scope: 'shared' as const };
  const intent = { eventId: 'pending', target, revision: 0, stageId: 'spec' as const, baseCommit: '', baseBlobs: {}, files: {}, status: 'failed' as const, createdAt: new Date().toISOString() }; await store.saveIntent(target, intent);
  await expect(f.centers.removeCenter(f.center.remoteId)).rejects.toThrow(/pending approval/i); await store.saveIntent(target, { ...intent, status: 'complete' });
  await store.saveDraft(target, { revision: 0, currentStageId: 'spec', baseCommit: '', baseBlobs: {}, changedStages: { spec: { gate: { status: 'pending_review' } } } });
  await f.centers.removeCenter(f.center.remoteId); expect((await f.config.read()).centers).toHaveLength(0);
  await expect(f.centers.removeCenter('local')).rejects.toThrow(/reserved/);
});
it('retains generated output while lifecycle publication owns the workspace', async () => {
  const { WorkspaceApplication } = await import('./application.js'), { AgentSettingsStore } = await import('../automation/agent-settings.js');
  const config = new WorkspaceConfig(join(root, 'home')), settings = new AgentSettingsStore(config.home);
  await settings.save({ revision: 0, defaultProfileId: 'local', profiles: [{ id: 'local', name: 'Local', agent: 'codex', command: process.execPath }] });
  let entered!: () => void, output!: (result: { content: string }) => void; const started = new Promise<void>(resolve => { entered = resolve; });
  const app = new WorkspaceApplication({ config, agentSettings: settings, businessContext: noMaterialBusinessContext(), executor: { available: async () => true, execute: async () => { entered(); return new Promise(resolve => { output = resolve; }); } } });
  await app.initialize(); const spec = await app.createSpec({ ticketId: 'Output', title: 'Output' }), target = { specId: spec.specId, scope: 'shared' as const };
  await app.start(target, { stageId: 'spec', expectedRevision: 0 }); await started;
  const release = await config.locks.acquire('lifecycle', config.home, 'publication');
  output({ content: 'Generated successfully' }); await new Promise(resolve => setTimeout(resolve, 100)); expect((await app.getFlow(target)).execution.status).toBe('running');
  await release(); await app.whenIdle(); const result = await app.getFlow(target); expect(result.currentStage.gate.status).toBe('pending_review'); expect(parseReferences((await app.artifact(target, 'spec')).content).body).toBe('Generated successfully'); await app.stop();
});
it('retains global repositories used by local Dev after their only remote center is removed', async () => {
  const { WorkspaceApplication } = await import('./application.js');
  const f = await fixture(); await f.config.importCodingPresets(f.center.remoteId, { schemaVersion: 1, repositories: [{ name: 'Business', url: 'https://example.com/business.git' }] });
  const repo = (await f.config.read()).codingRepositories[0], code = join(root, 'business'); await mkdir(code); git(code, 'init', '--initial-branch=feature'); git(code, 'remote', 'add', 'origin', repo.url);
  const app = new WorkspaceApplication({ config: f.config, businessContext: noMaterialBusinessContext(), runnerEnabled: false }); await app.initialize(); await app.setMapping(repo.repoId, code);
  const spec = await app.createSpec({ ticketId: 'LocalDev', title: 'Local Dev' }), store = await app.centers.getStore('local'), sharedTarget = { specId: spec.specId, scope: 'shared' as const }, flow = (await store.readFlow(sharedTarget)).workflow;
  for (const stage of flow.stages) { stage.gate = { status: 'approved' }; stage.aiStatus = 'done'; } flow.sharedVersion = 'approved-contract'; await store.saveWorkflow(sharedTarget, flow);
  await app.ensureDev(spec.specId, repo.repoId); await app.removeCenter(f.center.remoteId);
  const retained = (await app.repositories()).find(candidate => candidate.repoId === repo.repoId); expect(retained?.sources).toEqual([]); expect(retained?.mapping.valid).toBe(true);
  const dev = await app.ensureDev(spec.specId, repo.repoId); expect(dev.mapping?.valid).toBe(true); expect(dev.sharedStale).toBe(false); expect((await app.handoff(dev.target)).cwd).toBe(await f.config.validateDevelopmentPath(repo.repoId)); await app.stop();
});
it('serializes settings and the HTTP cache update entry point behind the lifecycle owner', async () => {
  const { vi } = await import('vitest'), { WorkspaceApplication } = await import('./application.js'), { registerWorkspaceRoutes } = await import('../dashboard/workspace-routes.js'), { default: Fastify } = await import('fastify');
  const f = await fixture(), app = new WorkspaceApplication({ config: f.config, businessContext: noMaterialBusinessContext(), runnerEnabled: false }), server = Fastify(); registerWorkspaceRoutes(server, { workspace: app } as never);
  const mapping = vi.spyOn(f.config, 'setDevelopmentPath').mockResolvedValue({ developmentPaths: { repo: '/mapped' } });
  const cache = vi.spyOn(f.config, 'updateCodingCache').mockResolvedValue({ repoId: 'repo', commit: 'commit', path: '/cache', branch: 'main' });
  const release = await f.config.locks.acquire('lifecycle', f.config.home, 'publication');
  const showing = app.setShowSpecs(f.center.remoteId, false), setting = app.setMapping('repo', '/mapped'), updating = server.inject({ method: 'POST', url: '/api/workspace/repositories/repo/update-cache' });
  await new Promise(resolve => setTimeout(resolve, 100)); const before = { showSpecs: (await f.config.read()).centers[0].showSpecs, mapping: mapping.mock.calls.length, cache: cache.mock.calls.length };
  await release(); const results = await Promise.all([showing, setting, updating]); expect(before).toEqual({ showSpecs: true, mapping: 0, cache: 0 }); expect(results[2].statusCode).toBe(200); expect(mapping).toHaveBeenCalledOnce(); expect(cache).toHaveBeenCalledOnce(); expect((await f.config.read()).centers[0].showSpecs).toBe(false);
  await server.close(); mapping.mockRestore(); cache.mockRestore();
});
it('surfaces frozen pending input after a crash between preset worktree integration and HEAD update', async () => {
  const { vi } = await import('vitest'), { GitWorkspace } = await import('./git.js');
  const home = join(root, 'local-home'), config = new WorkspaceConfig(home), presets = new PresetManagement(new SpecCenterService(config));
  const before = await presets.snapshot('local'), input = { name: 'Recovered', url: 'https://example.com/recovered.git', requestId: 'interrupted-integration', expectedBlob: before.expectedBlob };
  const originalGit = GitWorkspace.prototype.git;
  const spy = vi.spyOn(GitWorkspace.prototype, 'git').mockImplementation(function (args, options) { if (args[0] === 'update-ref') return Promise.reject(new Error('Simulated integration interruption')); return originalGit.call(this, args, options); });
  try { await expect(presets.add('local', input)).rejects.toThrow(/integration interruption/); } finally { spy.mockRestore(); }
  expect(await readFile(join(config.centerCheckout('local'), 'coding-repositories.json'), 'utf8')).toContain('Recovered');
  const reopened = new PresetManagement(new SpecCenterService(new WorkspaceConfig(home))), recoverable = await reopened.snapshot('local');
  expect(recoverable.pending).toEqual(input); expect(recoverable.expectedBlob).toBe(input.expectedBlob); expect(recoverable.repositories).toEqual(before.repositories);
  await expect(reopened.add('local', { ...input, requestId: 'different' })).rejects.toThrow(/pending/);
  const result = await reopened.add('local', recoverable.pending!); expect(result.pending).toBeNull(); expect(result.repositories).toEqual([{ name: input.name, url: input.url }]);
  await writeFile(join(config.centerCheckout('local'), 'coding-repositories.json'), JSON.stringify({ schemaVersion: 1, repositories: [] }));
  await expect(reopened.snapshot('local')).rejects.toThrow(/local changes/);
  await expect(reopened.add('local', { name: 'New', url: 'https://example.com/new', expectedBlob: result.expectedBlob, requestId: 'new' })).rejects.toThrow(/local changes/);
});
it('restores a hidden archived center as visible with its original identity', async () => {
  const f = await fixture(); await f.config.setShowSpecs(f.center.remoteId, false); await f.centers.removeCenter(f.center.remoteId);
  const restored = await f.centers.addCenter({ name: 'Restored', url: f.bare, branch: 'main', rootDir: 'team' }); expect(restored.remoteId).toBe(f.center.remoteId); expect(restored.showSpecs).toBe(true);
});
it('updates retained cache origin when restored through an equivalent URL and rejects a mismatched cache', async () => {
  const f = await fixture(); await f.centers.removeCenter(f.center.remoteId);
  const url = 'file://' + f.bare, restored = await f.centers.addCenter({ name: 'Restored', url, branch: 'main', rootDir: 'team' });
  expect(restored.remoteId).toBe(f.center.remoteId); expect(restored.url).toBe(url); expect(git(f.checkout, 'remote', 'get-url', 'origin')).toBe(url);
  const unexpected = join(root, 'unexpected.git'); git(f.checkout, 'remote', 'set-url', 'origin', unexpected);
  expect(await f.centers.sync(f.center.remoteId)).toMatchObject({ status: 'failed', error: expect.stringMatching(/identity mismatch/i) }); expect(git(f.checkout, 'remote', 'get-url', 'origin')).toBe(unexpected);
});
