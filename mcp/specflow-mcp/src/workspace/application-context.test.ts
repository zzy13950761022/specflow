import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceApplication, type WorkspaceTurn } from './application.js';
import { WorkspaceConfig } from './config.js';
import { AgentSettingsStore } from '../automation/agent-settings.js';
import { EventBus } from '../core/event-bus.js';
import { runGit } from './git-command.js';
import { WorkspaceStore } from './store.js';
import { parseReferences } from '../business-context/references.js';
import { noMaterialBusinessContext } from '../test-support/business-context.js';

let home: string;
let app: WorkspaceApplication;
let config: WorkspaceConfig;
const turns: WorkspaceTurn[] = [];
let failNext: boolean;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'sf-context-'));
  config = new WorkspaceConfig(home);
  const settings = new AgentSettingsStore(home);
  await settings.save({ revision: 0, defaultProfileId: 'fixture', profiles: [{ id: 'fixture', name: 'Fixture', agent: 'codex', command: process.execPath }] });
  turns.length = 0;
  failNext = false;
  const businessContext = noMaterialBusinessContext();
  app = new WorkspaceApplication({ config, agentSettings: settings, events: new EventBus(), businessContext, executor: {
    available: async () => true,
    execute: async turn => { turns.push(turn); if (failNext) { failNext = false; throw new Error('Fixture execution failed'); } return { content: '# Scoped specification' }; },
  } });
  await app.initialize();
});
afterEach(async () => { await app?.stop(); await rm(home, { recursive: true, force: true }); });
async function repository(name: string) {
  const seed = join(home, name + '-seed');
  const remote = join(home, name + '.git');
  await mkdir(seed);
  await runGit(seed, ['init', '-b', 'main']);
  await runGit(seed, ['config', 'user.name', 'Fixture']);
  await runGit(seed, ['config', 'user.email', 'fixture@example.com']);
  await runGit(seed, ['config', 'commit.gpgsign', 'false']);
  await writeFile(join(seed, 'README.md'), '# ' + name);
  await runGit(seed, ['add', '.']); await runGit(seed, ['commit', '-m', 'Initial']);
  await runGit(home, ['clone', '--bare', seed, remote]);
  await runGit(seed, ['remote', 'add', 'origin', remote]);
  return { seed, remote, commit: (await runGit(seed, ['rev-parse', 'HEAD'])).trim() };
}
async function workspace(name: string, repositories: Array<{ name: string; url: string }>) {
  const repo = await repository(name);
  await mkdir(join(repo.seed, 'team'));
  await writeFile(join(repo.seed, 'team', 'coding-repositories.json'), JSON.stringify({ schemaVersion: 1, repositories }));
  await runGit(repo.seed, ['add', '.']); await runGit(repo.seed, ['commit', '-m', 'Presets']); await runGit(repo.seed, ['push', 'origin', 'main']);
  return app.addCenter({ name, url: repo.remote, branch: 'main', rootDir: 'team' });
}
function promptContext(turn: WorkspaceTurn) {
  return JSON.parse(turn.prompt.match(/^Approved scoped context: (.+)$/m)![1]);
}
it('syncs coding caches on Workspace add and Sync, while shared execution reads the cached catalog', async () => {
  const api = await repository('api'); const shared = await repository('shared'); const unrelated = await repository('unrelated');
  const center = await workspace('current', [{ name: 'coupon-api', url: api.remote }, { name: 'shared-types', url: shared.remote }]);
  await workspace('other', [{ name: 'other-app', url: unrelated.remote }, { name: 'shared-types', url: shared.remote }]);
  const repositories = (await config.read()).codingRepositories;
  const apiRepo = repositories.find(repo => repo.url === api.remote)!;
  const sharedRepo = repositories.find(repo => repo.url === shared.remote)!;
  const otherRepo = repositories.find(repo => repo.url === unrelated.remote)!;
  expect(repositories).toHaveLength(3);
  expect((await runGit(config.codingCheckout(apiRepo.repoId), ['rev-parse', 'HEAD'])).trim()).toBe(api.commit);
  const update = vi.spyOn(config, 'updateCodingCache');
  await writeFile(join(api.seed, 'new.ts'), 'export const latest = true;');
  await runGit(api.seed, ['add', '.']); await runGit(api.seed, ['commit', '-m', 'New API context']); await runGit(api.seed, ['push', 'origin', 'main']);
  const latest = (await runGit(api.seed, ['rev-parse', 'HEAD'])).trim();
  const spec = await app.createSpec({ ticketId: 'CTX-1', title: 'Coupon validation', remoteId: center.remoteId });
  await app.start({ specId: spec.specId, scope: 'shared' }, { stageId: 'spec', expectedRevision: 0 });
  await app.whenIdle();
  expect(turns).toHaveLength(1);
  expect(turns[0].cwd).toBe(join(home, 'cache'));
  const expected = [
    { name: 'api', repoId: apiRepo.repoId, url: api.remote, path: config.codingCheckout(apiRepo.repoId), commit: api.commit },
    { name: 'shared', repoId: sharedRepo.repoId, url: shared.remote, path: config.codingCheckout(sharedRepo.repoId), commit: shared.commit },
  ];
  expect(promptContext(turns[0]).codingRepositories).toEqual(expected);
  expect(turns[0].prompt).toContain('Use only the codingRepositories catalog');
  expect(turns[0].prompt).not.toContain(unrelated.remote);
  expect(turns[0].prompt).not.toContain(otherRepo.repoId);
  const target = { specId: spec.specId, scope: 'shared' as const };
  const view = await app.getFlow(target);
  await app.approve(target, { stageId: 'spec', expectedRevision: view.currentStage.revision });
  await app.start(target, { stageId: 'requirements', expectedRevision: 0 }); await app.whenIdle();
  expect(turns).toHaveLength(2);
  expect(promptContext(turns[1]).codingRepositories).toEqual(expected);
  expect(turns[1].prompt).not.toContain(otherRepo.repoId);
  await app.revise(target, { stageId: 'requirements', expectedRevision: 0, comment: 'Clarify contract' }); await app.whenIdle();
  await app.reject(target, { stageId: 'requirements', expectedRevision: 1, comment: 'Correct contract' }); await app.whenIdle();
  expect(promptContext(turns.at(-1)!).codingRepositories).toEqual(expected);
  expect(update).not.toHaveBeenCalled();
  expect((await app.sync(center.remoteId)).status).toBe('synced');
  expect(update.mock.calls.map(([id]) => id)).toEqual([apiRepo.repoId, sharedRepo.repoId]);
  update.mockClear();
  await app.revise(target, { stageId: 'requirements', expectedRevision: 2, comment: 'Use synchronized context' }); await app.whenIdle();
  expect(promptContext(turns.at(-1)!).codingRepositories).toEqual([{ ...expected[0], commit: latest }, expected[1]]);
  expect(update).not.toHaveBeenCalled();
  await app.approve(target, { stageId: 'requirements', expectedRevision: 3 });
  const store = (await app.centers.findSpec(spec.specId)).store;
  expect(parseReferences(await store.readArtifact(target, 'requirements.md')).body).toBe('# Scoped specification');
  expect(JSON.stringify((await store.readFlow(target)).workflow)).not.toContain(config.codingCheckout(apiRepo.repoId));
  await app.ensureDev(spec.specId, apiRepo.repoId);
  await app.setMapping(apiRepo.repoId, api.seed);
  await app.start({ specId: spec.specId, scope: 'dev', repoId: apiRepo.repoId }, { stageId: 'design', expectedRevision: 0 }); await app.whenIdle();
  expect(turns.at(-1)!.cwd).toBe(await realpath(api.seed));
  expect(promptContext(turns.at(-1)!).codingRepositories).toBeUndefined();
}, 40000);
it('passes an empty catalog for local specs even when other Workspace code is cached', async () => {
  const code = await repository('cached');
  await workspace('existing', [{ name: 'cached-app', url: code.remote }]);
  const repo = (await config.read()).codingRepositories[0];
  await config.updateCodingCache(repo.repoId);
  await app.createSpec({ ticketId: 'LOCAL-CTX', title: 'Local specification', autoRun: true }); await app.whenIdle();
  expect(turns).toHaveLength(1);
  expect(promptContext(turns[0]).codingRepositories).toEqual([]);
  expect(turns[0].prompt).toContain('Use only the codingRepositories catalog');
  expect(turns[0].prompt).not.toContain(repo.repoId);
});

it('retries a failed shared execution without updating its coding snapshot', async () => {
  const code = await repository('retry-code');
  const center = await workspace('retry-workspace', [{ name: 'retry-app', url: code.remote }]);
  const update = vi.spyOn(config, 'updateCodingCache');
  failNext = true;
  const spec = await app.createSpec({ ticketId: 'RETRY-CTX', title: 'Retry specification', remoteId: center.remoteId, autoRun: true });
  await app.whenIdle();
  const target = { specId: spec.specId, scope: 'shared' as const };
  const failed = await app.getFlow(target);
  expect(failed.execution.status).toBe('failed');
  update.mockClear();
  await writeFile(join(code.seed, 'latest.txt'), 'remote changed');
  await runGit(code.seed, ['add', '.']); await runGit(code.seed, ['commit', '-m', 'Remote update']); await runGit(code.seed, ['push', 'origin', 'main']);
  await app.start(target, { stageId: 'spec', expectedRevision: failed.currentStage.revision }); await app.whenIdle();
  expect((await app.getFlow(target)).execution.status).toBe('waiting_review');
  expect(turns).toHaveLength(2);
  expect(promptContext(turns[1]).codingRepositories[0].commit).toBe(code.commit);
  expect(update).not.toHaveBeenCalled();
});

it('marks Workspace Sync failed when a coding cache cannot be updated', async () => {
  const code = await repository('dirty-code');
  const center = await workspace('dirty-workspace', [{ name: 'dirty-app', url: code.remote }]);
  const repo = (await config.read()).codingRepositories[0];
  await writeFile(join(config.codingCheckout(repo.repoId), 'README.md'), 'local cache edits');
  const result = await app.sync(center.remoteId);
  expect(result.status).toBe('failed');
  expect((await app.centers.getCenter(center.remoteId)).syncStatus).toMatchObject({ status: 'failed', error: expect.stringContaining(repo.repoId) });
  expect((await config.read()).codingRepositories[0].syncStatus).toBe('failed');
});

it('updates coding commits without fetching Workspace presets or templates before Create & Start', async () => {
  const code = await repository('create-code');
  const added = await repository('new-code');
  const center = await workspace('create-workspace', [{ name: 'create-app', url: code.remote }]);
  const cachedCommit = (await runGit(config.centerCheckout(center.remoteId), ['rev-parse', 'HEAD'])).trim();
  const seed = join(home, 'create-workspace-seed');
  await writeFile(join(seed, 'team', 'coding-repositories.json'), JSON.stringify({ schemaVersion: 1, repositories: [{ name: 'create-app', url: code.remote }, { name: 'new-app', url: added.remote }] }));
  await mkdir(join(seed, 'team', 'prompt-templates'));
  await writeFile(join(seed, 'team', 'prompt-templates', 'spec.md'), 'Fresh Workspace SPEC template');
  await runGit(seed, ['add', '.']); await runGit(seed, ['commit', '-m', 'New presets']); await runGit(seed, ['push', 'origin', 'main']);
  await writeFile(join(code.seed, 'latest.txt'), 'fresh code');
  await runGit(code.seed, ['add', '.']); await runGit(code.seed, ['commit', '-m', 'New code']); await runGit(code.seed, ['push', 'origin', 'main']);
  const latest = (await runGit(code.seed, ['rev-parse', 'HEAD'])).trim();
  await app.createSpec({ ticketId: 'CREATE-CTX', title: 'Fresh context', remoteId: center.remoteId, autoRun: true }); await app.whenIdle();
  const updatedCenter = await app.centers.getCenter(center.remoteId);
  expect(updatedCenter.codingRepoIds).toHaveLength(1);
  expect(updatedCenter.syncStatus).toMatchObject({ status: 'synced', commit: cachedCommit });
  expect((await runGit(config.centerCheckout(center.remoteId), ['rev-parse', 'HEAD'])).trim()).toBe(cachedCommit);
  expect(turns).toHaveLength(1);
  expect(promptContext(turns[0]).codingRepositories.map((repo: { name: string; commit: string }) => ({ name: repo.name, commit: repo.commit }))).toEqual([{ name: 'create-code', commit: latest }]);
  expect(turns[0].prompt).not.toContain('Fresh Workspace SPEC template');
});

it('does not create a spec or launch an Agent when Create & Start coding update fails', async () => {
  const code = await repository('failed-create-code');
  const center = await workspace('failed-create-workspace', [{ name: 'failed-app', url: code.remote }]);
  const repo = (await config.read()).codingRepositories[0];
  await writeFile(join(config.codingCheckout(repo.repoId), 'README.md'), 'local edits');
  await expect(app.createSpec({ ticketId: 'FAILED-CREATE', title: 'Sync fails', remoteId: center.remoteId, autoRun: true })).rejects.toThrow(/local changes/);
  expect(await app.listSpecs()).toEqual([]);
  expect(turns).toHaveLength(0);
  expect((await app.centers.getCenter(center.remoteId)).syncStatus?.status).toBe('synced');
});

it('refreshes hidden Workspace specs and presets while preserving coding caches', async () => {
  const code = await repository('refresh-code');
  const added = await repository('refresh-added-code');
  const center = await workspace('refresh-workspace', [{ name: 'app', url: code.remote }]);
  await app.setShowSpecs(center.remoteId, false);
  const codeRepo = (await config.read()).codingRepositories[0];
  // A dirty coding cache cannot block a spec-only Refresh.
  await writeFile(join(config.codingCheckout(codeRepo.repoId), 'README.md'), 'keep cache edits');
  const seed = join(home, 'refresh-workspace-seed');
  const spec = await new WorkspaceStore(seed, 'team').createSpec({ ticketId: 'REMOTE-REFRESH', title: 'Remote specification' });
  await mkdir(join(seed, 'team', 'prompt-templates'));
  await writeFile(join(seed, 'team', 'prompt-templates', 'spec.md'), 'Refreshed template');
  await writeFile(join(seed, 'team', 'coding-repositories.json'), JSON.stringify({ schemaVersion: 1, repositories: [{ name: 'app', url: code.remote }, { name: 'added', url: added.remote }] }));
  await runGit(seed, ['add', '.']); await runGit(seed, ['commit', '-m', 'Remote spec and presets']); await runGit(seed, ['push', 'origin', 'main']);
  expect((await app.syncSpecWorkspaces()).results).toMatchObject([{ remoteId: center.remoteId, status: 'synced' }]);
  expect((await app.getSpec(spec.specId)).metadata.title).toBe('Remote specification');
  expect(await app.listSpecs()).toEqual([]);
  expect((await app.templates(center.remoteId)).find(t => t.stageId === 'spec')?.content).toBe('Refreshed template');
  expect((await app.centers.getCenter(center.remoteId)).codingRepoIds).toHaveLength(2);
  expect((await config.read()).codingRepositories.find(r => r.repoId === codeRepo.repoId)).toMatchObject({ commit: code.commit, syncStatus: 'synced' });
  const addedRepo = (await config.read()).codingRepositories.find(r => r.url === added.remote)!;
  expect(addedRepo.commit).toBeUndefined();
  await expect(runGit(config.codingCheckout(addedRepo.repoId), ['rev-parse', 'HEAD'])).rejects.toThrow();
});

it('syncs only the selected Workspace spec and configuration despite unavailable or dirty coding caches', async () => {
  const code = await repository('scoped-code');
  const current = await workspace('scoped-current', [{ name: 'app', url: code.remote }]);
  const other = await workspace('scoped-other', []);
  const otherHead = (await runGit(config.centerCheckout(other.remoteId), ['rev-parse', 'HEAD'])).trim();
  const cached = (await config.read()).codingRepositories[0];
  await writeFile(join(config.codingCheckout(cached.repoId), 'README.md'), 'preserve dirty cache');
  const seed = join(home, 'scoped-current-seed');
  const spec = await new WorkspaceStore(seed, 'team').createSpec({ ticketId: 'SCOPED-SYNC', title: 'Remote spec' });
  await writeFile(join(seed, 'team', 'coding-repositories.json'), JSON.stringify({ schemaVersion: 1, repositories: [{ name: 'app', url: code.remote }, { name: 'unavailable', url: join(home, 'unavailable.git') }] }));
  await runGit(seed, ['add', '.']); await runGit(seed, ['commit', '-m', 'New spec and presets']); await runGit(seed, ['push', 'origin', 'main']);
  const otherSeed = join(home, 'scoped-other-seed');
  await writeFile(join(otherSeed, 'README.md'), 'unrelated remote update');
  await runGit(otherSeed, ['add', '.']); await runGit(otherSeed, ['commit', '-m', 'Other changes']); await runGit(otherSeed, ['push', 'origin', 'main']);
  const update = vi.spyOn(config, 'updateCodingCache');
  const initialize = vi.spyOn(config, 'initializeCodingCache');
  const sync = vi.spyOn(app.centers, 'syncUnlocked');
  try {
    expect((await app.syncSpecWorkspace(current.remoteId)).status).toBe('synced');
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledWith(current.remoteId, { syncCodingRepositories: false });
    expect(update).not.toHaveBeenCalled();
    expect(initialize).not.toHaveBeenCalled();
    expect((await app.centers.getCenter(current.remoteId)).codingRepoIds).toHaveLength(2);
    expect((await app.getSpec(spec.specId)).metadata.title).toBe('Remote spec');
    expect(await readFile(join(config.codingCheckout(cached.repoId), 'README.md'), 'utf8')).toBe('preserve dirty cache');
    expect((await runGit(config.centerCheckout(other.remoteId), ['rev-parse', 'HEAD'])).trim()).toBe(otherHead);
  } finally { update.mockRestore(); initialize.mockRestore(); sync.mockRestore(); }
});

it('continues Refresh after a remote failure and preserves cached specs', async () => {
  const failed = await workspace('failed-refresh', []);
  const cached = await app.createSpec({ ticketId: 'CACHED-REFRESH', title: 'Cached spec', remoteId: failed.remoteId });
  await runGit(config.centerCheckout(failed.remoteId), ['remote', 'set-url', 'origin', join(home, 'wrong-origin.git')]);
  const healthy = await workspace('healthy-refresh', []);
  const seed = join(home, 'healthy-refresh-seed');
  const spec = await new WorkspaceStore(seed, 'team').createSpec({ ticketId: 'HEALTHY-REFRESH', title: 'Fresh spec' });
  await runGit(seed, ['add', '.']); await runGit(seed, ['commit', '-m', 'Fresh spec']); await runGit(seed, ['push', 'origin', 'main']);
  expect((await app.syncSpecWorkspaces()).results).toMatchObject([{ remoteId: failed.remoteId, status: 'failed' }, { remoteId: healthy.remoteId, status: 'synced' }]);
  expect((await app.listSpecs()).map(item => item.specId)).toEqual(expect.arrayContaining([cached.specId, spec.specId]));
});
