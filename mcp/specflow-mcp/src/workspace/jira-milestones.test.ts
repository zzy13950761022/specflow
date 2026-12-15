import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceConfig } from './config.js';
import { SpecCenterService } from './centers.js';
import { WorkspaceJiraComments } from './jira-comments.js';
import { WorkspaceJiraMilestones } from './jira-milestones.js';
import { runGit } from './git-command.js';
import { fingerprint } from '../core/check-runner.js';
import { JiraWritebackError } from '../integrations/jira.js';
import { createWorkflow, type FlowTarget, type ApprovalIntent } from './models.js';
import * as io from './io.js';
import { writeJson } from './io.js';

let home: string; let centers: SpecCenterService; let milestones: WorkspaceJiraMilestones; let target: FlowTarget; let code: string; let repoId: string;
let calls: string[]; let failure: JiraWritebackError | undefined; let currentStatus: string; let currentIdentity: typeof identity; let onStatusRead: (() => Promise<void>) | undefined;
const identity = { profileId: 'local', instanceId: 'https://jira.example.test', connectionId: 'a'.repeat(64) };
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'jira-milestones-'));
  const seed = join(home, 'seed'); await mkdir(seed); await runGit(seed, ['init', '-b', 'main']);
  await writeFile(join(seed, 'README.md'), 'Spec Workspace'); await runGit(seed, ['add', '.']); await runGit(seed, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Initial']);
  const bare = join(home, 'remote.git'); await runGit(home, ['clone', '--bare', seed, bare]);
  centers = new SpecCenterService(new WorkspaceConfig(home)); const center = await centers.addCenter({ name: 'Team', url: bare, branch: 'main' });
  await centers.config.importCodingPresets(center.remoteId, { schemaVersion: 1, repositories: [{ name: 'Code', url: 'https://github.com/team/code.git' }] });
  repoId = (await centers.config.read()).codingRepositories[0].repoId; code = join(home, 'code'); await mkdir(code); await runGit(code, ['init', '-b', 'feature']); await runGit(code, ['remote', 'add', 'origin', 'https://github.com/team/code.git']); await writeFile(join(code, 'feature.ts'), 'ready'); await runGit(code, ['add', '.']); await runGit(code, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Code']);
  await centers.config.setDevelopmentPath(repoId, code);
  const store = await centers.getStore(center.remoteId); const spec = await store.createSpec({ ticketId: 'TEST-1', title: 'Feature' }); target = { specId: spec.specId, scope: 'shared' };
  const shared = (await store.readFlow(target)).workflow; shared.sharedVersion = 'shared-1'; shared.stages.forEach(stage => { stage.gate = { status: 'approved' }; }); await store.saveWorkflow(target, shared);
  await centers.config.mutate(config => { config.centers[0].url = 'https://github.com/team/specs.git'; });
  calls = []; failure = undefined; currentStatus = 'Open'; currentIdentity = identity; onStatusRead = undefined;
  const client = { writebackIdentity: async () => currentIdentity, issue: async (key: string) => ({ key }), addApprovalComment: async () => ({}), statusWorkflow: async () => { await onStatusRead?.(); return { status: { name: currentStatus }, transitions: ['In Progress', 'In Review', 'Resolved'].map((name, i) => ({ id: String(i + 1), name, requiresFields: false })) }; }, transitionStatus: async (_key: string, destination: string) => { calls.push(destination); if (failure) throw failure; currentStatus = destination; return { name: destination }; } };
  milestones = new WorkspaceJiraMilestones(centers, new WorkspaceJiraComments(centers, client), client);
});
afterEach(async () => { await milestones.stop(); await rm(home, { recursive: true, force: true }); });
async function ready() {
  const store = (await centers.findSpec(target.specId)).store; const dev = { specId: target.specId, scope: 'dev' as const, repoId }; const flow = createWorkflow(dev, 'shared-1'); const source = await fingerprint(code);
  flow.currentStageId = 'ops'; flow.stages.forEach(stage => {
    stage.gate = { status: 'approved' }; flow.approvals.push({ stageId: stage.id, eventId: stage.id, revision: 0, actor: 'human', at: 'now', sharedVersion: 'shared-1', codeFingerprint: source });
    if (stage.id === 'test' || stage.id === 'build') stage.evidence = { runId: stage.id, stageId: stage.id, command: 'node', args: [], exitCode: 0, startedAt: 'now', finishedAt: 'now', codeFingerprint: source, codeChanged: false, timedOut: false, outputTruncated: false, outputPath: '', coverage: 1 };
    if (stage.id === 'develop') stage.subtasks = [{ id: 'task', description: 'Implement', dependencies: [], completed: true, status: 'done', attempt: 1, review: { id: 'report', status: 'approved', developRevision: 0, taskAttempt: 1, codeFingerprint: source, reportPath: 'reviews/task.md', submittedAt: 'now' } }];
  }); await store.saveWorkflow(dev, flow); return { store, dev, flow };
}
it('does not backfill status on initialization and includes repositories without Dev', async () => {
  await milestones.recover(); await milestones.whenIdle(); expect(calls).toHaveLength(0);
  expect((await milestones.state(target.specId)).delivery.repositories[0].ready).toBe(false);
  await ready(); await milestones.recover(); await milestones.whenIdle(); expect(calls).toHaveLength(0);
});
it('requires durable implementation authority and published design/plan approvals', async () => {
  const { store, dev, flow } = await ready(); flow.currentStageId = 'develop'; flow.stages[1].subtasks![0].completed = false; await store.saveWorkflow(dev, flow);
  await expect(milestones.recordStarted(dev, 'absent')).rejects.toThrow(/authority/i);
  await store.saveRuntime(dev, { status: 'running', runId: 'run', stageId: 'develop', revision: 0, phase: 'implementation' });
  await milestones.recordStarted(dev, 'run'); await milestones.whenIdle(); expect(calls).toEqual(['In Progress']);
  await milestones.recordStarted(dev, 'run'); await milestones.whenIdle(); expect(calls).toHaveLength(1);
});
it('enqueues review only after every configured repository is ready and never automatically completes', async () => {
  await ready(); await milestones.reconcile(target.specId, true); await milestones.whenIdle(); expect(calls).toEqual(['In Review']);
  expect((await milestones.state(target.specId)).acceptance).toBeNull();
  const { remoteId } = await centers.findSpec(target.specId); await centers.config.importCodingPresets(remoteId, { schemaVersion: 1, repositories: [{ name: 'Code', url: 'https://github.com/team/code.git' }, { name: 'Second', url: 'https://github.com/team/second.git' }] });
  expect((await milestones.state(target.specId)).delivery.ready).toBe(false);
});
it('binds human acceptance to the displayed source, scope and reviewed versions, with evidence for each repo', async () => {
  await ready(); const state = await milestones.state(target.specId);
  const input = { expectedDigest: state.digest, requestId: 'acceptance', accepted: true as const, deliveries: [{ repoId, evidenceUrl: 'https://ci.example/releases/1' }] };
  await expect(milestones.accept(target.specId, { ...input, deliveries: [] })).rejects.toThrow(/repository|evidence/i);
  await writeFile(join(code, 'feature.ts'), 'changed'); await expect(milestones.accept(target.specId, input)).rejects.toThrow(/changed|reload/i);
  await writeFile(join(code, 'feature.ts'), 'ready'); await milestones.accept(target.specId, input); await milestones.whenIdle(); expect(calls).toContain('Resolved');
  await milestones.accept(target.specId, input); await milestones.whenIdle(); expect(calls.filter(status => status === 'Resolved')).toHaveLength(1);
  expect((await milestones.state(target.specId)).acceptance).toMatchObject({ actor: 'human', current: true, deliveries: [{ repoId, evidenceUrl: input.deliveries[0].evidenceUrl }] });
});
it('invalidates frozen jobs when shared requirements or scope change and does not retarget Jira', async () => {
  const { store } = await ready(); failure = new JiraWritebackError('auth_required', 'Sign in'); await milestones.reconcile(target.specId, true); await milestones.whenIdle();
  const job = (await milestones.state(target.specId)).jobs[0]; failure = undefined; const shared = (await store.readFlow(target)).workflow; shared.sharedVersion = 'new'; await store.saveWorkflow(target, shared);
  await milestones.retry(target.specId, job.id); await milestones.whenIdle(); expect(calls).toHaveLength(1); expect((await milestones.state(target.specId)).jobs[0].status).toBe('superseded');
});
it('recovers jobs without replaying uncertain writes and skips already advanced Jira status', async () => {
  const { store } = await ready(); failure = new JiraWritebackError('uncertain', 'Unknown'); await milestones.reconcile(target.specId, true); await milestones.whenIdle(); const job = (await milestones.state(target.specId)).jobs[0];
  await expect(milestones.retry(target.specId, job.id)).rejects.toThrow(/uncertain/i);
  await writeJson(store.localPath(target, 'jira-milestones/jobs/' + job.id + '.json'), { ...job, status: 'running', ownerPid: 2147483647 });
  await milestones.recover(); await milestones.whenIdle(); expect(calls).toHaveLength(1); expect((await milestones.state(target.specId)).jobs[0].status).toBe('uncertain');
  failure = undefined; currentStatus = 'Resolved';
  const other = await ready(); other.flow.stages[3].evidence!.runId = 'new-build'; await other.store.saveWorkflow(other.dev, other.flow);
  await milestones.reconcile(target.specId, true); await milestones.whenIdle(); expect(calls).toHaveLength(1); expect((await milestones.state(target.specId)).jobs.some(item => item.status === 'succeeded')).toBe(true);
});
it('pins the first resolved Jira connection and retains safe explicit retry', async () => {
  await ready(); failure = new JiraWritebackError('blocked', 'Permission denied'); await milestones.reconcile(target.specId, true); await milestones.whenIdle(); const job = (await milestones.state(target.specId)).jobs[0];
  currentIdentity = { ...identity, connectionId: 'b'.repeat(64) }; failure = undefined; await milestones.retry(target.specId, job.id); await milestones.whenIdle(); expect(calls).toHaveLength(1); expect((await milestones.state(target.specId)).jobs[0].status).toBe('blocked');
});
it('rechecks source after Jira preflight before dispatch', async () => {
  await ready();
  onStatusRead = async () => { await writeFile(join(code, 'feature.ts'), 'changed during preflight'); };
  await milestones.reconcile(target.specId, true); await milestones.whenIdle(); expect(calls).toHaveLength(0);
  expect((await milestones.state(target.specId)).jobs[0].status).toBe('superseded');
});
async function approvedMilestoneIntent() {
  const { store, dev } = await ready();
  const intent: ApprovalIntent = { target: dev, eventId: 'build-event', stageId: 'build', revision: 0, baseCommit: '', baseBlobs: {}, files: {}, status: 'complete', commit: 'a'.repeat(40), createdAt: 'now', jiraMilestoneTracking: true };
  await store.saveIntent(dev, intent); return intent;
}
it('recovers first enrollment from a marked published intent after a publication-to-tracking crash', async () => {
  await approvedMilestoneIntent(); await milestones.recover(); await milestones.whenIdle(); expect(calls).toEqual(['In Review']);
  await milestones.recover(); await milestones.whenIdle(); expect(calls).toHaveLength(1);
});
it('recovers a marked first enrollment after the tracking file write fails', async () => {
  const intent = await approvedMilestoneIntent(); const write = io.writeJson;
  const spy = vi.spyOn(io, 'writeJson').mockImplementation(async (path, value) => { if (path.endsWith('/tracking.json')) throw new Error('Disk unavailable'); return write(path, value); });
  try { await milestones.afterPublication(intent); expect(calls).toHaveLength(0); expect((await milestones.state(target.specId)).error).toMatch(/recovery/i); }
  finally { spy.mockRestore(); }
  await milestones.recover(); await milestones.whenIdle(); expect(calls).toEqual(['In Review']);
});
it('shares the exact issue lock with the approval comment worker', async () => {
  await ready(); const key = createHash('sha256').update('TEST-1').digest('hex');
  const release = await centers.config.locks.acquire('flow', join(home, 'jira-comments', key), 'held-comment');
  try { await milestones.reconcile(target.specId, true); await milestones.whenIdle(); expect(calls).toHaveLength(0); expect((await milestones.state(target.specId)).jobs[0].status).toBe('pending'); }
  finally { await release(); }
  await milestones.recover(); await milestones.whenIdle(); expect(calls).toEqual(['In Review']);
});
