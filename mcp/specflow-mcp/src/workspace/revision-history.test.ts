import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceApplication, type WorkspaceTurn } from './application.js';
import { WorkspaceConfig } from './config.js';
import { AgentSettingsStore } from '../automation/agent-settings.js';
import { runGit } from './git-command.js';
import type { FlowTarget } from './models.js';
import { noMaterialBusinessContext } from '../test-support/business-context.js';

let home: string;
let config: WorkspaceConfig;
let settings: AgentSettingsStore;
let app: WorkspaceApplication;
let target: FlowTarget;
let fail: boolean;
let results: unknown;
const turns: WorkspaceTurn[] = [];
const items = [{ id: 'bo-comment', type: 'inline' as const, selectedText: 'Unrelated BO', contextSnippet: '6.2: Unrelated BO', comment: '这个 BO 和需求无关' },
  { id: 'summary-comment', type: 'summary' as const, comment: 'Preserve the API contract' }];
const result = '已在 6.2 中移除该 BO 的描述。';
const executor = { available: async () => true, execute: async (turn: WorkspaceTurn) => {
  turns.push(turn); if (fail) throw new Error('Generation failed');
  return { content: '# Draft\n\n## 6.2\nAPI contract retained.', commentResults: results };
} };
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'sf-revision-history-')); config = new WorkspaceConfig(home);
  settings = new AgentSettingsStore(home);
  await settings.save({ revision: 0, defaultProfileId: 'fixture', profiles: [{ id: 'fixture', name: 'Fixture', agent: 'codex', command: process.execPath }] });
  app = new WorkspaceApplication({ config, agentSettings: settings, businessContext: noMaterialBusinessContext(), executor }); await app.initialize();
  turns.length = 0; fail = false; results = undefined;
  const spec = await app.createSpec({ ticketId: 'HISTORY-1', title: 'Comment history' });
  target = { specId: spec.specId, scope: 'shared' };
  await app.start(target, { stageId: 'spec', expectedRevision: 0 }); await app.whenIdle();
});
afterEach(async () => { await app.stop(); await rm(home, { recursive: true, force: true }); });
const storeFor = async () => (await app.centers.findSpec(target.specId)).store;
async function revise(reviewComments = items) {
  const artifact = await app.artifact(target, 'spec');
  await app.revise(target, { stageId: 'spec', expectedRevision: artifact.revision, expectedDigest: artifact.digest, comment: 'Review feedback', reviewComments });
  await app.whenIdle();
}

it('returns individual read-only history with the generated draft and retains it across a restart before approval', async () => {
  results = [{ commentId: items[0].id, result }, { commentId: items[1].id, result: 'API contract retained.' }];
  await revise();
  const artifact = await app.artifact(target, 'spec');
  expect(artifact.historyComments).toEqual(items.map(item => expect.objectContaining({ ...item, submittedRevision: 1, resultRevision: 1, result: item.id === items[0].id ? result : 'API contract retained.' })));
  expect(turns.at(-1)!.reviewComments.map(item => item.id)).toEqual(items.map(item => item.id));
  expect(turns.at(-1)!.prompt).toContain('Return commentResults for every historical comment');
  const store = await storeFor();
  expect((await store.readFlow(target)).draft?.comments?.[0].items).toEqual(items);
  expect(JSON.stringify((await store.readFlow(target)).workflow)).not.toContain('bo-comment');
  await app.stop(); app = new WorkspaceApplication({ config, agentSettings: settings, businessContext: noMaterialBusinessContext(), executor }); await app.initialize();
  expect((await app.artifact(target, 'spec')).historyComments).toEqual(artifact.historyComments);
});

it('evaluates all prior comments again and never fills missing current results from older output', async () => {
  results = [{ commentId: 'bo-comment', result }]; await revise();
  const next = [{ id: 'new-comment', type: 'summary' as const, comment: 'Explain 6.2' }];
  results = [{ commentId: 'new-comment', result: 'Clarified 6.2.' }, { commentId: 'bo-comment', result: '' },
    { commentId: 'summary-comment', result: 'One answer' }, { commentId: 'summary-comment', result: 'Conflicting answer' },
    { commentId: 'unknown', result: 'Unrelated' }];
  await revise(next);
  const history = (await app.artifact(target, 'spec')).historyComments;
  expect(history).toHaveLength(3);
  expect(history.find(item => item.id === 'bo-comment')?.result).toBeUndefined();
  expect(history.find(item => item.id === 'summary-comment')?.result).toBeUndefined();
  expect(history.find(item => item.id === 'new-comment')).toMatchObject({ result: 'Clarified 6.2.', resultRevision: 2 });
  expect(turns.at(-1)!.reviewComments.map(item => item.id)).toEqual(['bo-comment', 'summary-comment', 'new-comment']);
  expect((await app.getFlow(target)).currentStage.gate.status).toBe('pending_review');
});

it('keeps the previous version results when generation fails and records new feedback without a fake result', async () => {
  results = [{ commentId: 'bo-comment', result }]; await revise(); fail = true;
  await revise([{ id: 'new-comment', type: 'summary', comment: 'Explain 6.2' }]);
  const history = (await app.artifact(target, 'spec')).historyComments;
  expect(history.find(item => item.id === 'bo-comment')).toMatchObject({ result, resultRevision: 1 });
  expect(history.find(item => item.id === 'new-comment')?.result).toBeUndefined();
});

it('clears comments and results after successful archival and does not bring them back after restart', async () => {
  results = [{ commentId: 'bo-comment', result }]; await revise();
  await app.approve(target, { stageId: 'spec', expectedRevision: 1 });
  const store = await storeFor();
  expect((await app.artifact(target, 'spec')).historyComments).toEqual([]);
  expect((await store.readFlow(target)).draft?.commentResults?.spec).toBeUndefined();
  expect((await store.readFlow(target)).draft?.comments?.filter(item => item.stageId === 'spec') ?? []).toEqual([]);
  const archived = await runGit(store.checkout, ['show', 'HEAD:' + store.flowRelativePath(target) + '/workflow.json']);
  expect(archived).not.toContain('bo-comment'); expect(archived).not.toContain('commentResults');
  await app.stop(); app = new WorkspaceApplication({ config, agentSettings: settings, businessContext: noMaterialBusinessContext(), executor }); await app.initialize();
  expect((await app.artifact(target, 'spec')).historyComments).toEqual([]);
});

it('clears only the approved stage and preserves another stage draft results', async () => {
  results = [{ commentId: 'bo-comment', result }]; await revise();
  const store = await storeFor(); const draft = (await store.readFlow(target)).draft!;
  draft.comments!.push({ stageId: 'requirements', revision: 1, verdict: 'revise', comment: 'Other-stage feedback', at: new Date().toISOString() });
  draft.commentResults!.requirements = { revision: 1, results: [{ commentId: 'other', result: 'Other-stage result' }] };
  await store.saveDraft(target, draft);
  await app.approve(target, { stageId: 'spec', expectedRevision: 1 });
  const remaining = (await store.readFlow(target)).draft!;
  expect(remaining.commentResults?.spec).toBeUndefined();
  expect(remaining.commentResults?.requirements?.results).toEqual([{ commentId: 'other', result: 'Other-stage result' }]);
  expect(remaining.comments).toHaveLength(1);
  expect(remaining.comments![0].stageId).toBe('requirements');
});

it('preserves history after a failed archive push and clears it when the frozen approval retry succeeds', async () => {
  const seed = join(home, 'seed'); const bare = join(home, 'remote.git'); await mkdir(seed);
  await runGit(seed, ['init', '-b', 'main']); await writeFile(join(seed, 'README.md'), 'Center');
  await runGit(seed, ['add', '.']); await runGit(seed, ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.com', 'commit', '-m', 'Initial']);
  await runGit(home, ['clone', '--bare', seed, bare]);
  const center = await app.addCenter({ name: 'Remote', url: bare, branch: 'main' });
  const spec = await app.createSpec({ ticketId: 'REMOTE-HISTORY', title: 'Remote history', remoteId: center.remoteId });
  target = { specId: spec.specId, scope: 'shared' };
  await app.start(target, { stageId: 'spec', expectedRevision: 0 }); await app.whenIdle();
  results = [{ commentId: 'bo-comment', result }]; await revise();
  await writeFile(join(bare, 'hooks/pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await expect(app.approve(target, { stageId: 'spec', expectedRevision: 1 })).rejects.toThrow(/push failed/i);
  expect((await app.artifact(target, 'spec')).historyComments).toHaveLength(2);
  const pending = (await app.getFlow(target)).pendingApprovals[0];
  await rm(join(bare, 'hooks/pre-receive')); await app.retryApproval(target, pending.eventId);
  expect((await app.artifact(target, 'spec')).historyComments).toEqual([]);
}, 30000);

it('keeps legacy merged comments stable and excludes other stages and reject-only feedback', async () => {
  await app.revise(target, { stageId: 'spec', expectedRevision: 0, comment: 'Legacy merged feedback' }); await app.whenIdle();
  const first = (await app.artifact(target, 'spec')).historyComments;
  expect(first).toHaveLength(1); expect(first[0].comment).toBe('Legacy merged feedback');
  const store = await storeFor(); const draft = (await store.readFlow(target)).draft!;
  draft.comments!.unshift({ stageId: 'requirements', revision: 1, verdict: 'revise', comment: 'Other stage', at: 'before' });
  draft.comments!.push({ stageId: 'spec', revision: 1, verdict: 'reject', comment: 'Reject-only feedback', at: 'after' });
  await store.saveDraft(target, draft);
  expect((await app.artifact(target, 'spec')).historyComments).toEqual(first);
});

it('rejects duplicate or reused structured comment IDs before changing the reviewed revision', async () => {
  await expect(revise([items[0], items[0]])).rejects.toThrow(/comment.*ID|duplicate/i);
  expect((await app.getFlow(target)).currentStage.revision).toBe(0);
  await revise();
  await expect(revise([items[0]])).rejects.toThrow(/comment.*ID|duplicate/i);
  expect((await app.getFlow(target)).currentStage.revision).toBe(1);
});

it('does not let new comments collide with a synthesized legacy history ID', async () => {
  await app.revise(target, { stageId: 'spec', expectedRevision: 0, comment: 'Legacy feedback' }); await app.whenIdle();
  const legacy = (await app.artifact(target, 'spec')).historyComments[0];
  await expect(revise([{ id: legacy.id, type: 'summary', comment: 'New feedback' }])).rejects.toThrow(/comment.*ID|duplicate/i);
  expect((await app.getFlow(target)).currentStage.revision).toBe(1);
});
