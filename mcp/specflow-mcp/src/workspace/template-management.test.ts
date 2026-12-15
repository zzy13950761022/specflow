import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { WorkspaceConfig } from './config.js';
import { SpecCenterService } from './centers.js';
import { TemplateManagement } from './template-management.js';
import { BLUEPRINT_DEFAULTS } from '../prompts/template-defaults.js';
import { contentHash } from './template-schema.js';
let root: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'sf-templates-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
async function fixture(home = 'home') {
  const bare = join(root, 'remote.git'), author = join(root, 'author');
  await mkdir(bare); git(bare, 'init', '--bare', '--initial-branch=main'); git(root, 'clone', bare, author);
  await mkdir(join(author, 'team')); await writeFile(join(author, 'README.md'), 'baseline'); git(author, 'add', '.'); git(author, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-m', 'initial'); git(author, 'push', 'origin', 'main');
  const centers = new SpecCenterService(new WorkspaceConfig(join(root, home))); const center = await centers.addCenter({ name: 'Team', url: bare, branch: 'main', rootDir: 'team' });
  return { bare, author, centers, id: center.remoteId, checkout: centers.config.centerCheckout(center.remoteId), templates: new TemplateManagement(centers) };
}
const input = (view: any, requestId: string, content = '  Human {{title}}\n') => ({ requestId, content, expectedBlobs: view.expectedBlobs, templateDigest: view.templateDigest });
it('saves raw curated templates locally and resets both files to blueprint defaults', async () => {
  const centers = new SpecCenterService(new WorkspaceConfig(join(root, 'local'))), templates = new TemplateManagement(centers);
  const first = await templates.snapshot('local', 'spec'); expect(first.source).toBe('blueprint-default');
  const saved = await templates.save('local', 'spec', input(first, 'save')); expect(saved.template.content).toBe('  Human {{title}}\n'); expect(saved.template.source).toBe('repo-curated');
  const { content: ignored, ...resetInput } = input(saved.template, 'reset');
  const reset = await templates.reset('local', 'spec', resetInput); expect(reset.template.source).toBe('blueprint-default'); expect(reset.template.expectedBlobs).toEqual({ template: null, metadata: null });
});
it('publishes only nested template paths, preserves unrelated dirt and replays requests', async () => {
  const f = await fixture(), first = await f.templates.snapshot(f.id, 'spec');
  await writeFile(join(f.checkout, 'README.md'), 'staged'); git(f.checkout, 'add', 'README.md');
  const data = input(first, 'save'); const saved = await f.templates.save(f.id, 'spec', data);
  expect(git(f.bare, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'main').split('\n')).toEqual(['team/prompt-templates/spec.md', 'team/prompt-templates/spec.meta.json']);
  expect(git(f.checkout, 'show', ':README.md')).toBe('staged'); const head = git(f.bare, 'rev-parse', 'main');
  await f.templates.save(f.id, 'spec', data); expect(git(f.bare, 'rev-parse', 'main')).toBe(head);
  await expect(f.templates.save(f.id, 'spec', { ...data, content: 'changed' })).rejects.toMatchObject({ statusCode: 409 });
  await writeFile(join(f.checkout, saved.template.path), 'dirty'); expect((await f.templates.snapshot(f.id, 'spec')).content).toBe(data.content);
  await expect(f.templates.save(f.id, 'spec', input(saved.template, 'dirty'))).rejects.toMatchObject({ statusCode: 409 });
});
it('retains failed pushes, guards removal and retries without publishing draft content', async () => {
  const f = await fixture(), first = await f.templates.snapshot(f.id, 'spec');
  await writeFile(join(f.bare, 'hooks/pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await expect(f.templates.save(f.id, 'spec', input(first, 'retry'))).rejects.toMatchObject({ statusCode: 503, requestId: 'retry' });
  const reopened = new TemplateManagement(new SpecCenterService(new WorkspaceConfig(f.centers.config.home)));
  const pending = await reopened.snapshot(f.id, 'spec'); expect(pending.content).toBe(first.content); expect(pending.pendingRequestId).toBe('retry');
  await expect(f.centers.removeCenter(f.id)).rejects.toThrow(/pending/);
  await rm(join(f.bare, 'hooks/pre-receive')); expect((await reopened.retry(f.id, 'spec', 'retry')).template.source).toBe('repo-curated');
});
it('compares both blobs across clients, allowing changes to another stage', async () => {
  const f = await fixture();
  const otherCenters = new SpecCenterService(new WorkspaceConfig(join(root, 'other')));
  const other = await otherCenters.addCenter({ name: 'Other', url: f.bare, branch: 'main', rootDir: 'team' });
  const templates = new TemplateManagement(otherCenters), first = await f.templates.snapshot(f.id, 'spec'), stale = await templates.snapshot(other.remoteId, 'spec');
  await f.templates.save(f.id, 'spec', input(first, 'first'));
  await expect(templates.save(other.remoteId, 'spec', input(stale, 'conflict'))).rejects.toMatchObject({ statusCode: 409 });
  const design = await templates.snapshot(other.remoteId, 'design');
  await templates.save(other.remoteId, 'design', input(design, 'design'));
  expect(git(f.bare, 'show', 'main:team/prompt-templates/spec.md')).toBe('Human {{title}}');
  await f.centers.sync(f.id);
  const current = await f.templates.snapshot(f.id, 'spec');
  git(f.author, 'pull', '--ff-only'); await writeFile(join(f.author, 'team/prompt-templates/spec.meta.json'), JSON.stringify({ curated: true, owner: 'remote' }));
  git(f.author, 'add', '.'); git(f.author, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-m', 'metadata'); git(f.author, 'push', 'origin', 'main');
  await expect(f.templates.save(f.id, 'spec', input(current, 'meta-conflict'))).rejects.toMatchObject({ statusCode: 409 });
}, 15000);
it('preserves metadata extensions, validates hashes, and supports legacy curated metadata', async () => {
  const f = await fixture();
  await mkdir(join(f.author, 'team/prompt-templates')); await writeFile(join(f.author, 'team/prompt-templates/spec.md'), 'legacy');
  const meta = join(f.author, 'team/prompt-templates/spec.meta.json');
  await writeFile(meta, JSON.stringify({ status: 'curated', owner: { team: 'A' } })); git(f.author, 'add', '.'); git(f.author, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-m', 'legacy'); git(f.author, 'push', 'origin', 'main'); await f.centers.sync(f.id);
  const legacy = await f.templates.snapshot(f.id, 'spec'); expect(legacy.source).toBe('repo-curated');
  const saved = await f.templates.save(f.id, 'spec', input(legacy, 'curated', 'raw\n'));
  expect(saved.template.metadata).toMatchObject({ owner: { team: 'A' }, curated: true, status: 'curated', curatedHash: contentHash('raw\n') });
  git(f.author, 'pull', '--ff-only'); await writeFile(join(f.author, 'team/prompt-templates/spec.md'), 'tampered'); git(f.author, 'add', '.'); git(f.author, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-m', 'tampered'); git(f.author, 'push', 'origin', 'main'); await f.centers.sync(f.id);
  expect((await f.templates.snapshot(f.id, 'spec')).source).toBe('repo-draft');
}, 15000);
it('recovers published requests after sync failure without another commit', async () => {
  const f = await fixture(), first = await f.templates.snapshot(f.id, 'spec');
  const sync = vi.spyOn(f.centers, 'syncUnlocked').mockResolvedValueOnce({ status: 'failed', conflicts: [], missing: [], error: 'sync interrupted' });
  await expect(f.templates.save(f.id, 'spec', input(first, 'sync-retry'))).rejects.toMatchObject({ statusCode: 503, requestId: 'sync-retry', publication: { status: 'published' } });
  const head = git(f.bare, 'rev-parse', 'main'); expect((await f.templates.snapshot(f.id, 'spec')).content).toBe(first.content); sync.mockRestore();
  const result = await f.templates.retry(f.id, 'spec', 'sync-retry'); expect(result.template.source).toBe('repo-curated'); expect(git(f.bare, 'rev-parse', 'main')).toBe(head);
});
it('detects changed defaults without a Git blob and rejects unknown centers and stages', async () => {
  const templates = new TemplateManagement(new SpecCenterService(new WorkspaceConfig(join(root, 'local'))));
  await expect(templates.snapshot('missing', 'spec')).rejects.toMatchObject({ statusCode: 404 });
  await expect(templates.snapshot('local', '../escape' as any)).rejects.toMatchObject({ statusCode: 400 });
  const first = await templates.snapshot('local', 'spec'), previous = BLUEPRINT_DEFAULTS.spec;
  try { BLUEPRINT_DEFAULTS.spec += '\nchanged'; await expect(templates.save('local', 'spec', input(first, 'stale-default'))).rejects.toMatchObject({ statusCode: 409 }); } finally { BLUEPRINT_DEFAULTS.spec = previous; }
});
it('keeps the applied baseline visible if sync changes HEAD but fails before completion', async () => {
  const f = await fixture(), first = await f.templates.snapshot(f.id, 'spec'), originalSync = f.centers.syncUnlocked.bind(f.centers);
  const sync = vi.spyOn(f.centers, 'syncUnlocked').mockImplementationOnce(async (id, options) => { await originalSync(id, options); return { status: 'failed', conflicts: [], missing: [], error: 'after integration' }; });
  await expect(f.templates.save(f.id, 'spec', input(first, 'partial-sync'))).rejects.toMatchObject({ statusCode: 503 });
  expect((await f.templates.snapshot(f.id, 'spec')).content).toBe(first.content); sync.mockRestore();
  expect((await f.templates.retry(f.id, 'spec', 'partial-sync')).template.content).toBe('  Human {{title}}\n');
});
it('rebases one rejected push on an unrelated concurrent remote change', async () => {
  const f = await fixture(), first = await f.templates.snapshot(f.id, 'spec'), baseline = git(f.bare, 'rev-parse', 'main');
  const marker = join(root, 'pushed');
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const hook = '#!/bin/sh\nif test ! -f ' + quote(marker) + '; then\n touch ' + quote(marker) + '\n echo changed > ' + quote(join(f.author, 'README.md')) + '\n git -C ' + quote(f.author) + ' add README.md\n git -C ' + quote(f.author) + ' -c user.name=Test -c user.email=t@example.com commit -m concurrent\n git -C ' + quote(f.author) + ' push origin main\nfi\n';
  await writeFile(join(f.checkout, '.git/hooks/pre-push'), hook, { mode: 0o755 });
  const saved = await f.templates.save(f.id, 'spec', input(first, 'race'));
  expect(saved.template.source).toBe('repo-curated'); expect(git(f.bare, 'show', 'main:README.md')).toBe('changed'); expect(git(f.bare, 'rev-list', '--count', baseline + '..main')).toBe('2');
});
it('rejects staged target changes even when worktree equals HEAD', async () => {
  const f = await fixture(), first = await f.templates.snapshot(f.id, 'spec');
  const saved = await f.templates.save(f.id, 'spec', input(first, 'initial')); const path = join(f.checkout, saved.template.path);
  await writeFile(path, 'staged'); git(f.checkout, 'add', saved.template.path); await writeFile(path, saved.template.content);
  await expect(f.templates.save(f.id, 'spec', input(saved.template, 'staged-target'))).rejects.toMatchObject({ statusCode: 409 });
  expect(git(f.checkout, 'show', ':' + saved.template.path)).toBe('staged'); expect(await readFile(path, 'utf8')).toBe(saved.template.content);
});
it('rejects staged target mode changes and preserves their index mode', async () => {
  const f = await fixture(), first = await f.templates.snapshot(f.id, 'spec');
  const saved = await f.templates.save(f.id, 'spec', input(first, 'initial-mode'));
  git(f.checkout, 'update-index', '--chmod=+x', saved.template.path);
  await expect(f.templates.save(f.id, 'spec', input(saved.template, 'mode-change'))).rejects.toMatchObject({ statusCode: 409 });
  expect(git(f.checkout, 'ls-files', '--stage', '--', saved.template.path)).toMatch(/^100755 /);
  expect(await readFile(join(f.checkout, saved.template.path), 'utf8')).toBe(saved.template.content);
});
it('retains later target mode edits when retrying a failed publication', async () => {
  const f = await fixture();
  const first = await f.templates.snapshot(f.id, 'spec');
  const saved = await f.templates.save(f.id, 'spec', input(first, 'initial'));
  const hook = join(f.bare, 'hooks/pre-receive');
  await writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await expect(f.templates.save(f.id, 'spec', input(saved.template, 'pending-mode', 'New content'))).rejects.toMatchObject({ statusCode: 503 });
  git(f.checkout, 'update-index', '--chmod=+x', '--', saved.template.path);
  await rm(hook);
  await expect(f.templates.retry(f.id, 'spec', 'pending-mode')).rejects.toMatchObject({ statusCode: 503, requestId: 'pending-mode' });
  expect(git(f.checkout, 'ls-files', '--stage', '--', saved.template.path)).toMatch(/^100755 /);
  git(f.checkout, 'update-index', '--chmod=-x', '--', saved.template.path);
  expect((await f.templates.retry(f.id, 'spec', 'pending-mode')).template.content).toBe('New content');
});
it('retains an executable staged addition during first-template publication recovery', async () => {
  const f = await fixture();
  const first = await f.templates.snapshot(f.id, 'spec');
  const hook = join(f.bare, 'hooks/pre-receive');
  await writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await expect(f.templates.save(f.id, 'spec', input(first, 'added-mode', 'New content'))).rejects.toMatchObject({ statusCode: 503 });
  const path = join(f.checkout, first.path);
  await mkdir(join(f.checkout, 'team', 'prompt-templates'), { recursive: true });
  await writeFile(path, 'New content'); await chmod(path, 0o755);
  git(f.checkout, 'add', first.path); git(f.checkout, 'update-index', '--chmod=+x', '--', first.path);
  await rm(hook);
  await expect(f.templates.retry(f.id, 'spec', 'added-mode')).rejects.toMatchObject({ statusCode: 503, requestId: 'added-mode' });
  expect(git(f.checkout, 'ls-files', '--stage', '--', first.path)).toMatch(/^100755 /);
  await chmod(path, 0o644); git(f.checkout, 'update-index', '--chmod=-x', '--', first.path);
  expect((await f.templates.retry(f.id, 'spec', 'added-mode')).template.content).toBe('New content');
});
