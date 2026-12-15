import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceApplication, type WorkspaceTurn } from './application.js';
import { WorkspaceConfig } from './config.js';
import { AgentSettingsStore } from '../automation/agent-settings.js';
import { EventBus, type DomainEvent } from '../core/event-bus.js';
import { noMaterialBusinessContext } from '../test-support/business-context.js';

let home: string, app: WorkspaceApplication, turn: WorkspaceTurn, release: () => void, entered: Promise<void>;
let rejectTurn = false;
const events: DomainEvent[] = [];
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'workspace-progress-'));
  const settings = new AgentSettingsStore(home);
  await settings.save({ revision: 0, defaultProfileId: 'fixture', profiles: [{ id: 'fixture', name: 'Fixture', agent: 'codex', command: process.execPath }] });
  let ready!: () => void; entered = new Promise(resolve => { ready = resolve; });
  events.length = 0; rejectTurn = false;
  const bus = new EventBus(); bus.subscribe(event => events.push(event));
  app = new WorkspaceApplication({ config: new WorkspaceConfig(home), agentSettings: settings, events: bus, businessContext: noMaterialBusinessContext(), executor: { available: async () => true, execute: async value => {
    turn = value; ready(); await new Promise<void>(resolve => { release = resolve; value.signal.addEventListener('abort', resolve as () => void, { once: true }); });
    if (rejectTurn) throw new Error('Fixture failed');
    return { content: '# Finished specification' };
  } } });
  await app.initialize();
});
afterEach(async () => { release?.(); await app.stop(); await rm(home, { recursive: true, force: true }); });
async function start() {
  const spec = await app.createSpec({ ticketId: 'P-1', title: 'Progress' });
  const target = { specId: spec.specId, scope: 'shared' as const };
  await app.start(target, { stageId: 'spec', expectedRevision: 0 }); await entered;
  return target;
}
it('persists throttled live updates, recovers through reads and excludes progress from approved Git content', async () => {
  const target = await start();
  expect(typeof turn.onProgress).toBe('function');
  turn.onProgress({ type: 'message', text: 'Checking public API compatibility.' });
  for (let i = 0; i < 25; i++) turn.onProgress({ type: 'output', characters: 20 });
  await expect.poll(async () => (await app.getFlow(target)).execution.progress?.outputChars, { timeout: 5000 }).toBe(500);
  expect(events.filter(e => e.type === 'workspace.progress')).toHaveLength(1);
  const progress = (await app.getFlow(target)).execution.progress!;
  expect(progress.messages.at(-1)?.text).toBe('Checking public API compatibility.');
  expect(progress.runId).toBe(turn.authority.runId);
  const store = (await app.centers.findSpec(target.specId)).store;
  expect((await store.readFlow(target)).runtime?.progress).toEqual(progress);
  turn.onProgress({ type: 'message', text: 'Ready for review.' }); release(); await app.whenIdle();
  const final = await app.getFlow(target);
  expect(final.execution.status).toBe('waiting_review');
  expect(final.execution.progress?.finishedAt).toBeTruthy();
  expect(final.execution.progress?.messages.at(-1)?.text).toBe('Ready for review.');
  expect(final.execution.cwd).toBe(turn.cwd);
  await app.approve(target, { stageId: 'spec', expectedRevision: 0 });
  expect(await readFile(join(store.flowPath(target), 'workflow.json'), 'utf8')).not.toMatch(/Checking public API|outputChars|progress/);
});
it('freezes stop progress and discards callbacks from the revoked run after another Start', async () => {
  const target = await start(); const old = turn;
  old.onProgress({ type: 'message', text: 'Before stop' });
  const paused = await app.pause(target, { stageId: 'spec', expectedRevision: 0, expectedRunId: old.authority.runId });
  expect(paused.execution.progress?.activity).toBe('stopped');
  expect(paused.execution.progress?.messages.at(-1)?.text).toBe('Before stop');
  await app.whenIdle();
  await app.start(target, { stageId: 'spec', expectedRevision: 0 });
  await expect.poll(() => turn.authority.runId).not.toBe(old.authority.runId);
  old.onProgress({ type: 'message', text: 'Stale update' });
  turn.onProgress({ type: 'message', text: 'New run' }); release(); await app.whenIdle();
  const final = (await app.getFlow(target)).execution.progress!;
  expect(final.runId).toBe(turn.authority.runId);
  expect(final.messages.map(m => m.text)).toEqual(['New run']);
});
it('keeps the last message and end time after failure', async () => {
  const target = await start(); rejectTurn = true;
  turn.onProgress({ type: 'message', text: 'Read the shared contract' }); release(); await app.whenIdle();
  const view = await app.getFlow(target);
  expect(view.execution.status).toBe('failed');
  expect(view.execution.progress?.activity).toBe('failed');
  expect(view.execution.progress?.messages.at(-1)?.text).toBe('Read the shared contract');
  expect(view.execution.finishedAt).toBe(view.execution.progress?.finishedAt);
});
