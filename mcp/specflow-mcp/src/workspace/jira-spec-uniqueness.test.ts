import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkspaceApplication } from './application.js';
import { WorkspaceConfig } from './config.js';
import { AgentSettingsStore } from '../automation/agent-settings.js';

let home: string;
let app: WorkspaceApplication;
const execute = vi.fn(async () => ({ content: '# Generated artifact' }));
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'jira-spec-unique-'));
  const config = new WorkspaceConfig(home);
  const agentSettings = new AgentSettingsStore(home);
  await agentSettings.save({ revision: 0, defaultProfileId: 'test', profiles: [{ id: 'test', name: 'Test', agent: 'codex', command: process.execPath }] });
  execute.mockClear();
  app = new WorkspaceApplication({ config, agentSettings, executor: { available: async () => true, execute } });
  await app.initialize();
});
afterEach(async () => { await app.stop(); await rm(home, { recursive: true, force: true }); });

it('normalizes Jira keys and rejects another Spec without changing the existing one', async () => {
  const existing = await app.createSpec({ ticketId: ' task-73558 ', title: 'Actual extension status' });
  expect(existing.ticketId).toBe('TASK-73558');
  const store = (await app.centers.findSpec(existing.specId)).store;
  const before = await readFile(join(store.specPath(existing.specId), 'shared', 'workflow.json'), 'utf8');
  await expect(app.createSpec({ ticketId: 'TASK-73558', title: 'Duplicate scope' })).rejects.toMatchObject({
    statusCode: 409, code: 'JIRA_SPEC_ALREADY_EXISTS', ticketId: 'TASK-73558',
    existingSpecs: [{ specId: existing.specId, remoteId: 'local', title: existing.title }],
  });
  expect((await app.listSpecs()).map(spec => spec.specId)).toEqual([existing.specId]);
  expect(await readFile(join(store.specPath(existing.specId), 'shared', 'workflow.json'), 'utf8')).toBe(before);
});

it('serializes concurrent creation across application instances sharing a workspace', async () => {
  const other = new WorkspaceApplication({ config: new WorkspaceConfig(home), runnerEnabled: false });
  try {
    const requests = await Promise.allSettled([
      app.createSpec({ ticketId: 'TASK-73558', title: 'First' }),
      other.createSpec({ ticketId: 'task-73558', title: 'Second' }),
    ]);
    expect(requests.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = requests.find(result => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'JIRA_SPEC_ALREADY_EXISTS' });
    expect(await app.listSpecs()).toHaveLength(1);
  } finally { await other.stop(); }
});

it('includes hidden centers and legacy key spelling when checking existing Jira specs', async () => {
  await app.config.addCenter({ remoteId: 'hidden', name: 'Hidden', url: 'https://example.com/specs.git', branch: 'main', rootDir: '/' });
  const store = await app.centers.getStore('hidden'); await store.initialize();
  const existing = await store.createSpec({ ticketId: 'task-73558', title: 'Legacy hidden record' });
  await app.config.setShowSpecs('hidden', false);
  expect(await app.listSpecs()).toHaveLength(0);
  await expect(app.createSpec({ ticketId: 'TASK-73558', title: 'Duplicate local' })).rejects.toMatchObject({
    code: 'JIRA_SPEC_ALREADY_EXISTS', existingSpecs: [{ specId: existing.specId, remoteId: 'hidden' }],
  });
});

it('does not execute or refresh coding repositories for a duplicate Create & Start', async () => {
  await app.createSpec({ ticketId: 'TASK-73558', title: 'Existing' });
  const update = vi.spyOn(app.config, 'updateCodingCache');
  await expect(app.createSpec({ ticketId: 'TASK-73558', title: 'Duplicate', autoRun: true })).rejects.toMatchObject({ code: 'JIRA_SPEC_ALREADY_EXISTS' });
  await app.whenIdle();
  expect(execute).not.toHaveBeenCalled(); expect(update).not.toHaveBeenCalled();
});

it('reports the existing Jira Spec even when no execution Agent is available', async () => {
  await app.createSpec({ ticketId: 'TASK-73558', title: 'Existing' });
  const offline = new WorkspaceApplication({ config: new WorkspaceConfig(home), runnerEnabled: false });
  try {
    await expect(offline.createSpec({ ticketId: 'TASK-73558', title: 'Duplicate', autoRun: true })).rejects.toMatchObject({ code: 'JIRA_SPEC_ALREADY_EXISTS' });
  } finally { await offline.stop(); }
});

it('leaves non-Jira identifiers and independent Jira tickets unchanged', async () => {
  const first = await app.createSpec({ ticketId: 'planning-note', title: 'First exploration' });
  const second = await app.createSpec({ ticketId: 'planning-note', title: 'Second exploration' });
  expect(first.specId).not.toBe(second.specId); expect(first.ticketId).toBe('planning-note');
  await app.createSpec({ ticketId: 'TASK-73558', title: 'One Jira' });
  await app.createSpec({ ticketId: 'TASK-73559', title: 'Another Jira' });
  expect(await app.listSpecs()).toHaveLength(4);
});

it('returns all old duplicate records through read-only lookup without selecting a winner', async () => {
  const store = await app.centers.getStore('local');
  const one = await store.createSpec({ ticketId: 'TASK-73558', title: 'Lifecycle scope' });
  const two = await store.createSpec({ ticketId: 'task-73558', title: 'Status scope' });
  const before = await store.listSpecs();
  const result = await app.findJiraSpecs(' task-73558 ');
  expect(result.ticketId).toBe('TASK-73558');
  expect(new Set(result.existingSpecs.map(spec => spec.specId))).toEqual(new Set([one.specId, two.specId]));
  expect(await store.listSpecs()).toEqual(before);
  expect(await app.findJiraSpecs('planning-note')).toEqual({ ticketId: null, existingSpecs: [] });
});

it('does not treat an unreadable existing record as permission to create another Jira Spec', async () => {
  const existing = await app.createSpec({ ticketId: 'TASK-73558', title: 'Existing' });
  const store = await app.centers.getStore('local');
  await writeFile(join(store.specPath(existing.specId), 'spec.json'), '{broken');
  await expect(app.createSpec({ ticketId: 'TASK-73559', title: 'Unknown uniqueness' })).rejects.toThrow();
});
