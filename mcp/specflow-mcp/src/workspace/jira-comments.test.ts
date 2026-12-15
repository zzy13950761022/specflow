import { afterEach, beforeEach, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceConfig } from './config.js';
import { SpecCenterService } from './centers.js';
import { GitWorkspace } from './git.js';
import { runGit } from './git-command.js';
import { WorkspaceJiraComments } from './jira-comments.js';
import { JiraWritebackError } from '../integrations/jira.js';
import { writeJson } from './io.js';
import type { FlowTarget } from './models.js';

let home: string; let centers: SpecCenterService; let comments: WorkspaceJiraComments; let target: FlowTarget;
let calls: string[]; let failure: JiraWritebackError | undefined; let discoveryFailure: Error | undefined; let currentIdentity: typeof identity;
const identity = { profileId: 'local', instanceId: 'https://jira.example.test', connectionId: 'a'.repeat(64) };
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'workspace-jira-comments-'));
  const seed = join(home, 'seed'); await mkdir(seed); await runGit(seed, ['init', '-b', 'main']);
  await writeFile(join(seed, 'README.md'), 'Spec center'); await runGit(seed, ['add', '.']);
  await runGit(seed, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Initial']);
  const bare = join(home, 'remote.git'); await runGit(home, ['clone', '--bare', seed, bare]);
  centers = new SpecCenterService(new WorkspaceConfig(home));
  const center = await centers.addCenter({ name: 'Team', url: bare, branch: 'main', rootDir: '/specflow' });
  const store = await centers.getStore(center.remoteId);
  const metadata = await store.createSpec({ ticketId: 'TEST-1', title: 'Feature' }); target = { specId: metadata.specId, scope: 'shared' };
  calls = []; failure = undefined; discoveryFailure = undefined; currentIdentity = identity;
  comments = new WorkspaceJiraComments(centers, { writebackIdentity: async () => { if (discoveryFailure) throw discoveryFailure; return currentIdentity; }, issue: async key => ({ key, summary: 'Feature', description: '' }), addApprovalComment: async (_key, body) => { calls.push(body); if (failure) throw failure; return { commentId: '10001' }; } });
});
afterEach(async () => { await comments?.stop(); await rm(home, { recursive: true, force: true }); });
async function bind() { await automaticRemote(); return comments.state(target); }
async function automaticRemote(url = 'git@github.com:team/spec-workspace.git') {
  const { remoteId } = await centers.findSpec(target.specId);
  await centers.config.mutate(config => { config.centers.find(center => center.remoteId === remoteId)!.url = url; });
}
it('automatically derives the ticket and document URL without opting in', async () => {
  await automaticRemote();
  const state = await comments.state(target);
  expect(state.binding).toMatchObject({ enabled: true, issueKey: 'TEST-1', documentBaseUrl: 'https://github.com/team/spec-workspace', instanceId: identity.instanceId });
  expect((await comments.state(target)).binding?.version).toBe(state.binding?.version);
  expect(calls).toHaveLength(0);
  const intent = await approval(); await comments.afterPublication(intent); await comments.whenIdle();
  expect(calls).toHaveLength(1); expect(calls[0]).toContain('/blob/' + intent.commit);
});
it.each([true, false])('does not block approval when Jira availability changes after preview (%s)', async initiallyAvailable => {
  await automaticRemote();
  if (!initiallyAvailable) discoveryFailure = new JiraWritebackError('blocked', 'Configure Jira MCP.');
  const preview = await comments.state(target);
  discoveryFailure = initiallyAvailable ? new JiraWritebackError('blocked', 'Configure Jira MCP.') : undefined;
  const plan = await comments.prepare(target, { stageId: 'spec', revision: 0, phase: 'artifact', paths: ['artifacts/spec.md'], expectedBindingVersion: preview.binding!.version });
  expect(plan).toBeDefined();
});
it('keeps the original job identifier so recovery cannot duplicate already sent MVP comments', async () => {
  await automaticRemote(); const intent = await approval();
  await comments.afterPublication(intent); await comments.whenIdle();
  const originalId = createHash('sha256').update(JSON.stringify([identity.instanceId, 'TEST-1', target, intent.eventId])).digest('hex');
  expect((await comments.state(target)).jobs[0].id).toBe(originalId);
  await comments.recover(); await comments.whenIdle(); expect(calls).toHaveLength(1);
});
it('does not retarget a frozen approval when the configured Jira connection changes', async () => {
  await automaticRemote(); const intent = await approval();
  currentIdentity = { ...identity, instanceId: 'https://other-jira.example', connectionId: 'b'.repeat(64) };
  await comments.afterPublication(intent); await comments.whenIdle();
  expect((await comments.state(target)).jobs[0].status).toBe('blocked'); expect(calls).toHaveLength(0);
});
it('retains approved comments when Jira is not configured and can retry after setup', async () => {
  await automaticRemote(); discoveryFailure = new JiraWritebackError('blocked', 'Configure Jira MCP.');
  const intent = await approval(); expect(intent.status).toBe('complete'); expect(intent.jiraCommentPlan).toBeDefined();
  await comments.afterPublication(intent); await comments.whenIdle();
  const job = (await comments.state(target)).jobs[0]; expect(job.status).toBe('blocked'); expect(calls).toHaveLength(0);
  discoveryFailure = undefined; await comments.retry(target, job.id); await comments.whenIdle();
  expect((await comments.state(target)).jobs[0].status).toBe('succeeded'); expect(calls).toHaveLength(1);
});
it('blocks an automatic comment if the repository changes before dispatch', async () => {
  await automaticRemote(); const intent = await approval(); await automaticRemote('https://github.com/another/spec.git');
  await comments.afterPublication(intent); await comments.whenIdle();
  expect((await comments.state(target)).jobs[0].status).toBe('blocked'); expect(calls).toHaveLength(0);
});
async function approval(eventId = 'event-one', phase: 'artifact' | 'plan' | 'reports' = 'artifact') {
  const item = await centers.findSpec(target.specId); const git = new GitWorkspace(item.store, { home, remote: 'origin', branch: 'main' });
  const path = await item.store.writeArtifact(target, 'spec.md', '# Frozen reviewed content');
  const draft = await git.beginDraft(target, 0, 'spec');
  const flow = (await item.store.readFlow(target)).workflow; flow.stages[0].artifact = { kind: 'markdown', path }; flow.stages[0].gate = { status: 'pending_review' };
  await item.store.saveDraft(target, { ...draft, changedStages: { spec: flow.stages[0] } });
  const state = await comments.state(target);
  const jiraCommentPlan = await comments.prepare(target, { stageId: 'spec', revision: 0, phase, paths: [path], expectedBindingVersion: state.binding?.version });
  return git.approve(target, { eventId, stageId: 'spec', revision: 0, workflow: flow, jiraCommentPlan });
}
it('explains why local and file repositories cannot publish document links', async () => {
  expect((await comments.state(target)).binding).toBeNull();
  expect((await comments.state(target)).unavailableReason).toContain('GitHub');
  expect(await comments.prepare(target, { stageId: 'spec', revision: 0, phase: 'artifact', paths: ['artifacts/spec.md'] })).toBeUndefined();
  const local = await centers.initializeLocal(); const spec = await local.createSpec({ ticketId: 'LOCAL-1', title: 'Local' });
  expect((await comments.state({ specId: spec.specId, scope: 'shared' })).unavailableReason).toContain('remote');
});
it('pins the reviewed binding and links the published commit without replaying notifications', async () => {
  await bind();
  await expect(comments.prepare(target, { stageId: 'spec', revision: 0, phase: 'artifact', paths: ['artifacts/spec.md'], expectedBindingVersion: 'stale' })).rejects.toThrow(/settings changed/i);
  const intent = await approval(); expect(intent.status).toBe('complete');
  await comments.enqueue(intent); await comments.enqueue(intent); await comments.whenIdle();
  expect(calls).toHaveLength(1); expect(calls[0]).toContain('/blob/' + intent.commit + '/specflow/specs/' + target.specId + '/shared/artifacts/spec.md');
  expect(calls[0]).toContain('Approval event: event-one'); expect((await comments.state(target)).jobs[0]).toMatchObject({ status: 'succeeded', commentId: '10001' });
});
it('does not enqueue a failed publication', async () => {
  await bind(); const intent = await approval();
  await comments.enqueue({ ...intent, status: 'failed' }); await comments.whenIdle();
  expect(calls).toHaveLength(0); expect((await comments.state(target)).jobs).toHaveLength(0);
});
it('recovers the publication-to-enqueue crash gap from frozen intent plans', async () => {
  await bind(); const intent = await approval();
  await comments.recover(); await comments.whenIdle();
  expect(calls).toHaveLength(1); expect(calls[0]).toContain(intent.commit!);
  await comments.recover(); await comments.whenIdle(); expect(calls).toHaveLength(1);
});
it('keeps Jira failure independent and retries only known failed writes', async () => {
  await bind(); const intent = await approval(); failure = new JiraWritebackError('auth_required', 'Sign in');
  await comments.enqueue(intent); await comments.whenIdle();
  let state = await comments.state(target); expect(state.jobs[0].status).toBe('auth_required'); expect(intent.status).toBe('complete');
  failure = undefined; await comments.retry(target, state.jobs[0].id); await comments.whenIdle();
  state = await comments.state(target); expect(state.jobs[0].status).toBe('succeeded'); expect(calls).toHaveLength(2);
  await expect(comments.retry(target, state.jobs[0].id)).rejects.toThrow(/cannot retry/i);
});
it('never replays uncertain or interrupted writes', async () => {
  await bind(); const intent = await approval(); failure = new JiraWritebackError('uncertain', 'Unknown');
  await comments.enqueue(intent); await comments.whenIdle(); const job = (await comments.state(target)).jobs[0];
  await expect(comments.retry(target, job.id)).rejects.toThrow(/cannot retry/i); expect(calls).toHaveLength(1);
  const store = (await centers.findSpec(target.specId)).store;
  await writeJson(store.localPath(target, 'jira-comments/jobs/' + job.id + '.json'), { ...job, status: 'running', ownerPid: 2147483647 });
  await comments.recover(); await comments.whenIdle(); expect((await comments.state(target)).jobs[0].status).toBe('uncertain'); expect(calls).toHaveLength(1);
});
it('blocks a frozen job if its ticket changes before dispatch', async () => {
  await bind(); const intent = await approval(); const { store, metadata } = await centers.findSpec(target.specId); await writeJson(join(store.specPath(target.specId), 'spec.json'), { ...metadata, ticketId: 'OTHER-2' });
  await comments.enqueue(intent); await comments.whenIdle();
  expect(calls).toHaveLength(0); expect((await comments.state(target)).jobs[0].status).toBe('blocked');
});
it('retains a failed enqueue warning when another approval was enqueued successfully', async () => {
  await bind(); const intent = await approval();
  await comments.afterPublication({ ...intent, eventId: 'failed-enqueue', jiraCommentPlan: { ...intent.jiraCommentPlan!, paths: ['artifacts/missing.md'] } });
  expect((await comments.state(target)).error).toBeDefined();
  await comments.afterPublication(intent); await comments.whenIdle();
  expect((await comments.state(target)).error).toBeDefined(); expect(calls).toHaveLength(1);
});
