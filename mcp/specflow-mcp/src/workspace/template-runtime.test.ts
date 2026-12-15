import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceApplication, type WorkspaceTurn } from './application.js';
import { WorkspaceConfig } from './config.js';
import { AgentSettingsStore } from '../automation/agent-settings.js';
import { runGit } from './git-command.js';
import { noMaterialBusinessContext } from '../test-support/business-context.js';

let home: string;
let app: WorkspaceApplication;
let release: (() => void) | undefined;
let nextTurn: Promise<WorkspaceTurn>;
let capture: (turn: WorkspaceTurn) => void;
const waitForTurn = () => { nextTurn = new Promise(resolve => { capture = resolve; }); };

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'sf-template-runtime-'));
  const settings = new AgentSettingsStore(home);
  await settings.save({ revision: 0, defaultProfileId: 'test', profiles: [{ id: 'test', name: 'Test', agent: 'codex', command: process.execPath }] });
  waitForTurn();
  app = new WorkspaceApplication({ config: new WorkspaceConfig(home), agentSettings: settings, businessContext: noMaterialBusinessContext(), executor: {
    available: async () => true,
    execute: async turn => {
      capture(turn);
      await new Promise<void>(resolve => { release = resolve; turn.signal.addEventListener('abort', resolve.bind(null, undefined), { once: true }); });
      return { content: 'Reviewed spec', acceptanceCriteria: [{ id: 'AC-1', given: 'A template', when: 'Started', then: 'Uses one version' }] };
    },
  } });
  await app.initialize();
});
afterEach(async () => { release?.(); await app.stop(); await rm(home, { recursive: true, force: true }); });

async function commitTemplate(content: string, stage = 'spec') {
  const store = await app.centers.getStore('local');
  await mkdir(join(store.checkout, 'prompt-templates'), { recursive: true });
  await writeFile(join(store.checkout, 'prompt-templates', stage + '.md'), content);
  await runGit(store.checkout, ['add', 'prompt-templates/' + stage + '.md']);
  await runGit(store.checkout, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Template version']);
}

it('pins template content and commit at Start, keeps authorized context stable, and next Start sees the new version', async () => {
  await commitTemplate('V1 {{ticketId}}');
  const first = await app.createSpec({ ticketId: 'PIN-1', title: 'Pinned' });
  const target = { specId: first.specId, scope: 'shared' as const };
  await app.start(target, { stageId: 'spec', expectedRevision: 0 });
  const turn = await nextTurn;
  const before = await app.context(target, turn.authority);
  expect(before).toHaveProperty('templateSnapshot.content', 'V1 {{ticketId}}');
  expect(before).toHaveProperty('templateSnapshot.commit');
  expect(turn.prompt).toContain('V1 PIN-1');
  await commitTemplate('V2 {{ticketId}}');
  const during = await app.context(target, turn.authority);
  expect(during.templateSnapshot).toEqual(before.templateSnapshot);
  expect((await app.templates('local')).find(t => t.stageId === 'spec')?.content).toBe('V2 {{ticketId}}');
  await expect(app.context(target, { ...turn.authority, runId: 'revoked' })).rejects.toThrow(/authority/);
  release!(); await app.whenIdle();
  waitForTurn();
  const second = await app.createSpec({ ticketId: 'PIN-2', title: 'New Start' });
  await app.start({ specId: second.specId, scope: 'shared' }, { stageId: 'spec', expectedRevision: 0 });
  const newTurn = await nextTurn;
  expect(newTurn.prompt).toContain('V2 PIN-2');
  const latest = await app.context(newTurn.target, newTurn.authority);
  expect(latest.templateSnapshot?.commit).not.toBe(before.templateSnapshot?.commit);
});

it('backfills a legacy runtime template once, after validating authority', async () => {
  await commitTemplate('Legacy template');
  const spec = await app.createSpec({ ticketId: 'LEGACY', title: 'Legacy' });
  const target = { specId: spec.specId, scope: 'shared' as const };
  await app.start(target, { stageId: 'spec', expectedRevision: 0 });
  const turn = await nextTurn;
  const store = await app.centers.getStore('local');
  const runtime = (await store.readFlow(target)).runtime!;
  delete runtime.templateSnapshot;
  await store.saveRuntime(target, runtime);
  await expect(app.context(target, { ...turn.authority, runId: 'invalid' })).rejects.toThrow(/authority/);
  expect((await store.readFlow(target)).runtime).not.toHaveProperty('templateSnapshot');
  const first = await app.context(target, turn.authority);
  expect(first).toHaveProperty('templateSnapshot.content', 'Legacy template');
  await commitTemplate('New template');
  expect((await app.context(target, turn.authority)).templateSnapshot).toEqual(first.templateSnapshot);
});

it('does not expand template variables introduced by a substituted title', async () => {
  await commitTemplate('Title: {{title}}');
  const spec = await app.createSpec({ ticketId: 'LITERAL', title: 'Keep {{buildCommand}} literal' });
  await app.start({ specId: spec.specId, scope: 'shared' }, { stageId: 'spec', expectedRevision: 0 });
  expect((await nextTurn).prompt).toContain('Title: Keep {{buildCommand}} literal');
});

it('keeps the same template across all implementation tasks in one Start', async () => {
  await app.stop();
  const config = new WorkspaceConfig(home);
  const turns: WorkspaceTurn[] = [];
  app = new WorkspaceApplication({ config, agentSettings: new AgentSettingsStore(home), businessContext: noMaterialBusinessContext(), executor: {
    available: async () => true,
    execute: async turn => {
      turns.push(turn);
      if (turn.phase === 'implementation') {
        if (turn.task!.id === 'first') await commitTemplate('DEVELOP V2', 'develop');
        return { summary: 'Implemented ' + turn.task!.id, files: [{ path: turn.task!.id + '.ts', content: 'export const ready = true;' }] };
      }
      return { content: 'Artifact', acceptanceCriteria: [{ id: 'AC-1', given: 'Two tasks', when: 'Started', then: 'Use one template' }],
        subtasks: ['first', 'second'].map(id => ({ id, description: id, requirementRef: 'AC-1', files: [id + '.ts'] })) };
    },
  } });
  await app.initialize();
  const spec = await app.createSpec({ ticketId: 'TASKS', title: 'Tasks' });
  const shared = { specId: spec.specId, scope: 'shared' as const };
  const runAndApprove = async (target: Parameters<WorkspaceApplication['start']>[0]) => {
    const view = await app.getFlow(target);
    const decision = { stageId: view.currentStage.id, expectedRevision: view.currentStage.revision };
    await app.start(target, decision); await app.whenIdle(); await app.approve(target, decision);
  };
  await runAndApprove(shared); await runAndApprove(shared);
  await config.addCenter({ name: 'Catalog', url: 'https://example.com/spec.git', branch: 'main', remoteId: 'catalog' });
  await config.importCodingPresets('catalog', { schemaVersion: 1, repositories: [{ name: 'Code', url: 'https://example.com/code.git' }] });
  const repoId = (await config.read()).codingRepositories[0].repoId;
  const code = join(home, 'code'); await mkdir(code);
  await runGit(code, ['init', '-b', 'feature']); await runGit(code, ['remote', 'add', 'origin', 'https://example.com/code.git']);
  await writeFile(join(code, 'README.md'), 'Code'); await runGit(code, ['add', '.']);
  await runGit(code, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Initial']);
  await app.setMapping(repoId, code); await app.ensureDev(spec.specId, repoId);
  const target = { specId: spec.specId, scope: 'dev' as const, repoId };
  await runAndApprove(target); await runAndApprove(target);
  await commitTemplate('DEVELOP V1', 'develop');
  await app.start(target, { stageId: 'develop', expectedRevision: 0 }); await app.whenIdle();
  const implementation = turns.filter(turn => turn.phase === 'implementation');
  expect(implementation).toHaveLength(2);
  expect(implementation[0].authority.runId).toBe(implementation[1].authority.runId);
  for (const turn of implementation) expect(turn.prompt).toContain('DEVELOP V1');
  expect((await app.templates('local')).find(t => t.stageId === 'develop')?.content).toBe('DEVELOP V2');
}, 30_000);
