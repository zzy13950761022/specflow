import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceApplication, type WorkspaceExecutor, type WorkspaceTurn } from './application.js';
import { WorkspaceConfig } from './config.js';
import { AgentSettingsStore } from '../automation/agent-settings.js';
import { EventBus } from '../core/event-bus.js';
import { runGit } from './git-command.js';
import { GitWorkspace } from './git.js';
import { RepoRegistry } from '../core/repo-registry.js';
import { WorkspaceTranslator } from './translation.js';
import { JiraWritebackError } from '../integrations/jira.js';
import { noMaterialBusinessContext } from '../test-support/business-context.js';
import { parseReferences } from '../business-context/references.js';

describe('scoped workspace application', { timeout: 30000 }, () => {
  let home: string; let app: WorkspaceApplication; let config: WorkspaceConfig;
  const turns: WorkspaceTurn[] = [];
  let twoTasks = false;
  let jiraCalls: string[]; let jiraStatusCalls: string[]; let jiraFailure: JiraWritebackError | undefined;
  const executor: WorkspaceExecutor = { available: async () => true, execute: async turn => { turns.push(turn); return turn.phase === 'implementation' ? { summary: 'Implemented', files: [{ path: 'feature.ts', content: 'export const ready = true;\n' }] } : { content: '# Reviewed artifact\n\nPOST /pricing requires currencyCode', acceptanceCriteria: [{ id: 'AC-1', given: 'A spec', when: 'Approved', then: 'It is shared' }], subtasks: [{ id: 'task-1', description: 'Implement feature', requirementRef: 'AC-1', files: ['feature.ts'] }, ...(twoTasks ? [{ id: 'task-2', description: 'Implement second feature', requirementRef: 'AC-1', files: ['feature.ts'] }] : [])] }; } };
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'workspace-app-')); process.env.SPECFLOW_HOME = home; turns.length = 0; twoTasks = false;
    config = new WorkspaceConfig(home); const settings = new AgentSettingsStore(home);
    await settings.save({ revision: 0, defaultProfileId: 'local', profiles: [{ id: 'local', name: 'Local agent', agent: 'codex', command: process.execPath }] });
    jiraCalls = []; jiraStatusCalls = []; jiraFailure = undefined;
    app = new WorkspaceApplication({ config, agentSettings: settings, events: new EventBus(), businessContext: noMaterialBusinessContext(), executor, jiraClient: {
      writebackIdentity: async () => ({ profileId: 'local', instanceId: 'https://jira.example.test', connectionId: 'a'.repeat(64) }),
      issue: async key => ({ key }),
      addApprovalComment: async (_key, comment) => { jiraCalls.push(comment); if (jiraFailure) throw jiraFailure; return { commentId: '10001' }; },
      statusWorkflow: async () => ({ status: { name: jiraStatusCalls.at(-1) ?? 'Open' }, transitions: ['In Progress', 'In Review', 'Resolved'].map((name, i) => ({ id: String(i + 1), name, requiresFields: false })) }),
      transitionStatus: async (_key, destination) => { jiraStatusCalls.push(destination); if (jiraFailure) throw jiraFailure; return { name: destination }; },
    } }); await app.initialize();
  });
  afterEach(async () => { await app?.stop(); delete process.env.SPECFLOW_HOME; await rm(home, { recursive: true, force: true }); });
  it('localizes only archived report Markdown and leaves workflow task and review fields in English', async () => {
    const { target, code } = await development(); await app.setMapping(target.repoId, code); await outputAndApprove(target);
    await app.start(target, { stageId: 'develop', expectedRevision: 0 }); await app.whenIdle();
    const store = (await app.centers.findSpec(target.specId)).store;
    let draft = (await store.readFlow(target)).draft!;
    draft.changedStages.develop!.subtasks![0].prompt = 'Archived requirements plugin'; await store.saveDraft(target, draft);
    await app.approve(target, { stageId: 'develop', expectedRevision: 0 });
    await app.start(target, { stageId: 'develop', expectedRevision: 0 }); await app.whenIdle();
    const report = (await app.reports(target))[0];
    draft = (await store.readFlow(target)).draft!;
    draft.changedStages.develop!.subtasks![0].reviewHistory = [{ ...report.review, id: 'older-review', status: 'approved', comment: 'History comment plugin' }];
    await store.saveDraft(target, draft);
    await app.reviewReport(target, report.subtaskId, { expectedReviewId: report.review.id, expectedRevision: 0, codeFingerprint: report.review.codeFingerprint, verdict: 'approved', comment: 'Archive comment plugin' });
    const settings = app.agentSettings; await settings.save({ ...await settings.load(), language: 'zh-CN' });
    await app.stop();
    let translations = 0;
    const translator = new WorkspaceTranslator(async turn => {
      translations++;
      const segments = JSON.parse(turn.prompt.split('Segments:\n')[1]);
      return { sessionId: 'translation', text: JSON.stringify({ segments: segments.map((segment: { id: string; text: string }) => ({ ...segment, text: segment.text.replaceAll('Archived requirements', '归档任务要求').replaceAll('Archive comment', '归档评论').replaceAll('History comment', '历史评论') })) }) };
    });
    app = new WorkspaceApplication({ config, agentSettings: settings, translator, businessContext: noMaterialBusinessContext(), runnerEnabled: false });
    const translated = (await app.reports(target))[0];
    expect(translations).toBe(1);
    expect(translated.localized?.prompt).toBe('Archived requirements plugin');
    expect(translated.localized?.review.comment).toBe('Archive comment plugin');
    expect(translated.localized?.reviewHistory?.[0].comment).toBe('History comment plugin');
    const publicFlow = (await store.readFlow(target)).workflow;
    publicFlow.stages.find(stage => stage.id === 'develop')!.subtasks![0].review!.comment = 'Later local comment';
    await store.saveWorkflow(target, publicFlow);
    const local = (await app.reports(target))[0];
    expect(local.source).toBe('draft'); expect(local.localized).toBeUndefined(); expect(local.review.comment).toBe('Later local comment');
  });
  async function outputAndApprove(target: Parameters<WorkspaceApplication['getFlow']>[0]) {
    let view = await app.getFlow(target); await app.start(target, { stageId: view.workflow.currentStageId, expectedRevision: view.currentStage.revision }); await app.whenIdle();
    view = await app.getFlow(target); await app.approve(target, { stageId: view.workflow.currentStageId, expectedRevision: view.currentStage.revision });
  }
  it('publishes an E2E approval comment with fixed links while preserving its shared dependency and coding milestones', async () => {
    const { target: dev, code } = await development(true);
    await mkdir(join(config.codingCheckout(dev.repoId), '..'), { recursive: true });
    await runGit(home, ['clone', code, config.codingCheckout(dev.repoId)]);
    const item = await app.centers.findSpec(dev.specId);
    await config.mutate(c => { c.centers.find(center => center.remoteId === item.remoteId)!.url = 'https://github.com/team/specs.git'; });
    const target = { specId: dev.specId, scope: 'e2e' as const };
    await app.ensureE2e(dev.specId);
    await app.start(target, { stageId: 'e2e_design', expectedRevision: 0 }); await app.whenIdle();
    expect((await app.getFlow(target)).execution.error).toBeUndefined();
    expect(jiraCalls).toEqual([]);
    const artifact = await app.artifact(target, 'e2e_design');
    const view = await app.getFlow(target);
    await app.approve(target, { stageId: 'e2e_design', expectedRevision: 0, expectedDigest: artifact.digest, jiraBindingVersion: view.jiraComments?.binding?.version }); await app.whenIdle();
    const intent = (await item.store.listIntents(target))[0];
    expect((await item.store.readFlow(target)).workflow.sharedVersion).toBe((await item.store.readFlow({ specId: dev.specId, scope: 'shared' })).workflow.sharedVersion);
    expect(jiraCalls).toHaveLength(1);
    expect(jiraCalls[0]).toContain('E2E_DESIGN r0 approved');
    expect(jiraCalls[0]).toContain('/blob/' + intent.commit + '/' + item.store.flowRelativePath(target) + '/artifacts/e2e_design.md');
    expect(jiraStatusCalls).toEqual([]);
    await app.jiraComments.recover(); await app.whenIdle(); expect(jiraCalls).toHaveLength(1);
  });
  it('writes In Progress only after the human starts approved implementation, without completing on report approval', async () => {
    const { target, code } = await development(true); await app.setMapping(target.repoId, code);
    const { remoteId } = await app.centers.findSpec(target.specId); await config.mutate(c => { c.centers.find(center => center.remoteId === remoteId)!.url = 'https://github.com/team/specs.git'; });
    await outputAndApprove(target); await outputAndApprove(target); await app.whenIdle(); expect(jiraStatusCalls).toEqual([]);
    const item = await app.centers.findSpec(target.specId);
    expect((await item.store.listIntents(target)).find(intent => intent.stageId === 'develop')?.jiraMilestoneTracking).toBe(true);
    expect(JSON.stringify((await item.store.readFlow(target)).workflow)).not.toContain('jiraMilestoneTracking');
    await app.start(target, { stageId: 'develop', expectedRevision: 0, expectedPhase: 'implementation', requestId: 'human-start' }); await app.whenIdle();
    expect(jiraStatusCalls).toEqual(['In Progress']);
    const report = (await app.reports(target))[0]; await app.reviewReport(target, report.subtaskId, { expectedReviewId: report.review.id, expectedRevision: 0, codeFingerprint: report.review.codeFingerprint, verdict: 'approved' }); await app.whenIdle();
    expect(jiraStatusCalls).toEqual(['In Progress']); expect((await app.jiraMilestones.state(target.specId)).acceptance).toBeNull();
  });
  it('writes only after human artifact approval and keeps Jira failure outside the approved gate', async () => {
    const { target, code } = await development(true); await app.setMapping(target.repoId, code);
    const { remoteId } = await app.centers.findSpec(target.specId); await config.mutate(c => { c.centers.find(center => center.remoteId === remoteId)!.url = 'https://github.com/team/specs.git'; });
    await app.start(target, { stageId: 'design', expectedRevision: 0 }); await app.whenIdle(); expect(jiraCalls).toHaveLength(0);
    const view = await app.getFlow(target);
    await expect(app.approve(target, { stageId: 'design', expectedRevision: 0, jiraBindingVersion: 'stale' })).rejects.toThrow(/Jira comments settings changed/i);
    expect(jiraCalls).toHaveLength(0);
    jiraFailure = new JiraWritebackError('auth_required', 'Sign in');
    const approved = await app.approve(target, { stageId: 'design', expectedRevision: 0, jiraBindingVersion: view.jiraComments!.binding!.version });
    await app.whenIdle(); expect(approved.workflow.currentStageId).toBe('develop');
    expect((await app.getFlow(target)).workflow.stages.find(stage => stage.id === 'design')!.gate.status).toBe('approved');
    expect((await app.jiraComments.state(target)).jobs[0].status).toBe('auth_required');
    expect(jiraCalls).toHaveLength(1); expect(jiraCalls[0]).toContain('DESIGN r0 approved (artifact)');
  });
  it('adds a Jira plan only when explicitly retrying an older unpublished approval', async () => {
    const { target, code } = await development(true); await app.setMapping(target.repoId, code);
    await app.start(target, { stageId: 'design', expectedRevision: 0 }); await app.whenIdle();
    const item = await app.centers.findSpec(target.specId);
    const bare = join(home, 'center.git'); const hook = join(bare, 'hooks', 'pre-receive');
    await writeFile(hook, '#!/bin/sh\necho "GH013: Commits must have verified signatures" >&2\nexit 1\n', { mode: 0o755 });
    await expect(app.approve(target, { stageId: 'design', expectedRevision: 0 })).rejects.toThrow(/verified signatures/);
    const pending = (await item.store.listIntents(target)).find(intent => intent.status === 'failed')!;
    expect(pending.jiraCommentPlan).toBeUndefined(); expect(jiraCalls).toHaveLength(0);
    await expect(app.approve(target, { stageId: 'design', expectedRevision: 0 })).rejects.toThrow(/pending.*Retry/i);
    expect((await item.store.listIntents(target)).filter(intent => intent.status !== 'complete')).toHaveLength(1);
    await config.mutate(c => { c.centers.find(center => center.remoteId === item.remoteId)!.url = 'https://github.com/team/specs.git'; });
    await rm(hook); await app.retryApproval(target, pending.eventId); await app.whenIdle();
    expect(jiraCalls).toHaveLength(1); expect(jiraCalls[0]).toContain('DESIGN r0 approved');
    expect((await item.store.readIntent(target, pending.eventId))!.jiraCommentPlan).toBeDefined();
    await app.initialize(); await app.whenIdle(); expect(jiraCalls).toHaveLength(1);
  });
  it('distinguishes DEVELOP plan and approved report links without publishing local bindings', async () => {
    const { target, code } = await development(true); await app.setMapping(target.repoId, code); await outputAndApprove(target);
    const { remoteId } = await app.centers.findSpec(target.specId); await config.mutate(c => { c.centers.find(center => center.remoteId === remoteId)!.url = 'https://github.com/team/specs.git'; });
    const binding = (await app.jiraComments.state(target)).binding!;
    await app.start(target, { stageId: 'develop', expectedRevision: 0 }); await app.whenIdle();
    await app.approve(target, { stageId: 'develop', expectedRevision: 0, jiraBindingVersion: binding.version }); await app.whenIdle();
    expect(jiraCalls[0]).toContain('DEVELOP r0 approved (plan)');
    await app.start(target, { stageId: 'develop', expectedRevision: 0 }); await app.whenIdle();
    const report = (await app.reports(target))[0];
    await app.reviewReport(target, report.subtaskId, { expectedReviewId: report.review.id, expectedRevision: 0, codeFingerprint: report.review.codeFingerprint, verdict: 'approved', jiraBindingVersion: binding.version }); await app.whenIdle();
    expect(jiraCalls).toHaveLength(2); expect(jiraCalls[1]).toContain('approved (reports)'); expect(jiraCalls[1]).toContain('/reviews/'); expect(jiraCalls[1]).not.toContain('/artifacts/develop.md');
    const store = (await app.centers.findSpec(target.specId)).store; const git = new GitWorkspace(store, { home });
    expect(await git.git(['ls-tree', '-r', '--name-only', 'HEAD'])).not.toContain('jira-comments');
    expect(JSON.stringify(await app.context(target))).not.toContain('jira.example.test');
  });
  async function development(remote = false, workflowKind: 'standard' | 'documentation' = 'standard') {
    let remoteId: string | undefined;
    if (remote) {
      const seed = join(home, 'center-seed'); const bare = join(home, 'center.git'); await mkdir(seed);
      await runGit(seed, ['init', '-b', 'main']); await writeFile(join(seed, 'README.md'), 'Spec center');
      await runGit(seed, ['add', '.']); await runGit(seed, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Initial']);
      await runGit(home, ['clone', '--bare', seed, bare]);
      remoteId = (await app.addCenter({ name: 'Remote', url: bare, branch: 'main' })).remoteId;
    }
    const spec = await app.createSpec({ ticketId: 'T-1', title: 'Feature', remoteId, workflowKind }); const shared = { specId: spec.specId, scope: 'shared' as const };
    await outputAndApprove(shared); await outputAndApprove(shared);
    const artifact = await app.artifact(shared, 'requirements');
    expect(artifact.artifact).toEqual({ kind: 'markdown', path: 'artifacts/requirements.md' });
    expect(artifact).not.toHaveProperty('data');
    const sharedStore = (await app.centers.findSpec(spec.specId)).store;
    await expect(readFile(join(sharedStore.flowPath(shared), 'artifacts/requirements.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await config.addCenter({ name: 'Preset', url: 'https://github.com/team/spec.git', branch: 'main', remoteId: 'preset' });
    await config.importCodingPresets('preset', { schemaVersion: 1, repositories: [{ name: 'Code', url: 'https://github.com/team/code.git' }] });
    if (remoteId) await config.importCodingPresets(remoteId, { schemaVersion: 1, repositories: [{ name: 'Code', url: 'https://github.com/team/code.git' }] });
    const repoId = (await config.read()).codingRepositories[0].repoId; const code = join(home, 'business'); await mkdir(code);
    await runGit(code, ['init', '-b', 'feature']); await runGit(code, ['remote', 'add', 'origin', 'https://github.com/team/code.git']);
    await writeFile(join(code, 'README.md'), 'original'); await runGit(code, ['add', '.']); await runGit(code, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Initial']);
    const target = { specId: spec.specId, scope: 'dev' as const, repoId }; await app.ensureDev(spec.specId, repoId); return { target, code, shared };
  }
  it('publishes approval without authorizing the next shared stage and keeps runtime private', async () => {
    const spec = await app.createSpec({ ticketId: 'T-1', title: 'Feature' }); const target = { specId: spec.specId, scope: 'shared' as const };
    await outputAndApprove(target); const view = await app.getFlow(target);
    expect(view.workflow.currentStageId).toBe('requirements'); expect(view.execution.status).toBe('ready'); expect(turns).toHaveLength(1);
    const store = (await app.centers.findSpec(spec.specId)).store;
    expect(await readFile(join(store.flowPath(target), 'workflow.json'), 'utf8')).not.toMatch(/runId|runnerPid|claims/);
    expect((await app.history(target)).approvals).toHaveLength(1);
    await app.initialize(); expect(turns).toHaveLength(1);
  });
  it('rejects every Dev start without mapping and uses the mapped feature branch when present', async () => {
    const { target, code } = await development();
    await expect(app.start(target, { stageId: 'design', expectedRevision: 0 })).rejects.toThrow(/mapping/i);
    await app.setMapping(target.repoId, code); await outputAndApprove(target);
    expect(turns.at(-1)?.cwd).toBe(await realpath(code)); expect(await runGit(code, ['branch', '--show-current'])).toBe('feature\n');
    expect(await readFile(join(code, 'README.md'), 'utf8')).toBe('original');
  });
  it('documentation completes after reviewed DESIGN without permitting implementation or checks', async () => {
    const { target, code, shared } = await development(false, 'documentation');
    expect((await app.getFlow(shared)).workflow.stages.filter(s => !s.skipped).map(s => s.id)).toEqual(['spec', 'requirements']);
    await app.setMapping(target.repoId, code);
    expect((await app.getFlow(target)).workflow.stages.filter(s => !s.skipped).map(s => s.id)).toEqual(['design']);
    await app.start(target, { stageId: 'design', expectedRevision: 0 }); await app.whenIdle();
    expect((await app.getFlow(target)).execution.status).toBe('waiting_review');
    await app.approve(target, { stageId: 'design', expectedRevision: 0 });
    const view = await app.getFlow(target);
    expect(view.execution.status).toBe('completed'); expect(view.workflow.currentStageId).toBe('design');
    for (const stageId of ['design', 'develop', 'test', 'build', 'deploy', 'ops'] as const) await expect(app.start(target, { stageId, expectedRevision: 0 })).rejects.toThrow();
    expect(turns.map(turn => turn.stageId)).toEqual(['spec', 'requirements', 'design']);
    expect(await stat(join(code, 'feature.ts')).catch(() => null)).toBeNull();
    expect((await app.listSpecs())[0]).toMatchObject({ devCompleted: 1, devTotal: 1 });
    await app.initialize(); expect((await app.getFlow(target)).execution.status).toBe('completed');
  });
  it('lists local document directories in Dev handoff while keeping Markdown contracts in agent prompts', async () => {
    const { target, code } = await development(); await app.setMapping(target.repoId, code);
    const before = await app.getFlow(target);
    const handoff = await app.handoff(target);
    expect(typeof handoff.context).toBe('string');
    expect(handoff.context).toContain('/specflow T-1');
    expect(handoff.context).toContain(target.specId);
    expect(handoff.context).toContain('Repository ID: ' + target.repoId);
    expect(handoff.context).toContain('Working directory: ' + await realpath(code));
    expect(handoff.context).toContain('get_workspace_flow');
    const store = (await app.centers.findSpec(target.specId)).store;
    expect(handoff.context).toContain('Shared documents directory: ' + store.flowPath({ specId: target.specId, scope: 'shared' }));
    expect(handoff.context).toContain('Dev documents directory: ' + store.flowPath(target));
    expect(handoff.context).not.toContain('POST /pricing requires currencyCode');
    expect(handoff.context).not.toContain('# Reviewed artifact');
    expect(handoff.context).not.toContain('Given A spec');
    expect(handoff.context).toContain('do not create another ticket');
    expect(handoff.context).not.toContain('"stages":');
    expect(handoff.authority).toBeNull();
    expect((await app.getFlow(target)).execution).toEqual(before.execution);
    expect(turns).toHaveLength(2);
    await app.start(target, { stageId: 'design', expectedRevision: 0 }); await app.whenIdle();
    expect(turns.at(-1)?.prompt).toContain('POST /pricing requires currencyCode');
  });
  it('builds shared IDE handoff text for the current stage without granting Start authority', async () => {
    const spec = await app.createSpec({ ticketId: 'SHARED-IDE', title: 'Shared handoff' });
    const handoff = await app.handoff({ specId: spec.specId, scope: 'shared' });
    expect(handoff.context).toContain('/specflow SHARED-IDE');
    expect(handoff.context).toContain('Scope: shared');
    expect(handoff.context).toContain('Current stage: SPEC');
    expect(handoff.context).toContain('Dashboard Start');
    expect(handoff.context).toContain('record_workspace_output');
    const store = (await app.centers.findSpec(spec.specId)).store;
    expect(handoff.context).toContain('Shared documents directory: ' + store.flowPath({ specId: spec.specId, scope: 'shared' }));
    expect(handoff.context).not.toContain('Dev documents directory:');
    expect(handoff.context).not.toContain('Repository ID:');
    expect(handoff.cwd).toBe(join(home, 'cache'));
    expect(handoff.authority).toBeNull();
    expect(turns).toHaveLength(0);
  });
  it('DEVELOP plan and exact-source reports have separate approvals, both leaving the next phase idle', async () => {
    const { target, code } = await development(); await app.setMapping(target.repoId, code); await outputAndApprove(target); await outputAndApprove(target);
    let view = await app.getFlow(target); expect(view.workflow.currentStageId).toBe('develop'); expect(view.phase).toBe('implementation');
    expect(turns).toHaveLength(4); await app.start(target, { stageId: 'develop', expectedRevision: view.currentStage.revision }); await app.whenIdle();
    const reports = await app.reports(target); expect(reports).toHaveLength(1); expect(reports[0].review.status).toBe('pending_review');
    await expect(app.reviewReport(target, 'task-1', { expectedReviewId: 'stale', expectedRevision: view.currentStage.revision, codeFingerprint: reports[0].review.codeFingerprint, verdict: 'approved' })).rejects.toThrow(/changed|token/i);
    await app.reviewReport(target, 'task-1', { expectedReviewId: reports[0].review.id, expectedRevision: view.currentStage.revision, codeFingerprint: reports[0].review.codeFingerprint, verdict: 'approved' });
    view = await app.getFlow(target); expect(view.workflow.currentStageId).toBe('test'); expect(view.execution.status).toBe('ready'); expect(turns).toHaveLength(5);
    expect(await readFile(join(code, 'feature.ts'), 'utf8')).toContain('ready');
  });
  it('refuses a repeated DEVELOP plan approval from a stale same-revision draft', async () => {
    const { target, code } = await development();
    await app.setMapping(target.repoId, code); await outputAndApprove(target); await outputAndApprove(target);
    const view = await app.getFlow(target);
    const store = (await app.centers.findSpec(target.specId)).store;
    const draft = await new GitWorkspace(store, { home }).beginDraft(target, view.currentStage.revision, 'develop');
    draft.changedStages.develop = { ...view.currentStage, gate: { status: 'pending_review' } };
    await store.saveDraft(target, draft);
    await expect(app.approve(target, { stageId: 'develop', expectedRevision: view.currentStage.revision })).rejects.toThrow(/already approved/i);
    expect((await store.readFlow(target)).workflow.approvals).toHaveLength(2);
  });
  it('publishes each report approval while retaining other pending reports across reload', async () => {
    twoTasks = true;
    const { target, code } = await development(true); await app.setMapping(target.repoId, code);
    await outputAndApprove(target); await outputAndApprove(target);
    let view = await app.getFlow(target);
    await app.start(target, { stageId: 'develop', expectedRevision: view.currentStage.revision }); await app.whenIdle();
    const reports = await app.reports(target);
    const first = reports[0]; const second = reports[1];
    await app.reviewReport(target, first.subtaskId, { expectedReviewId: first.review.id, expectedRevision: first.review.developRevision, codeFingerprint: first.review.codeFingerprint, verdict: 'approved' });
    view = await app.getFlow(target);
    expect(view.publicWorkflow.stages.find(s => s.id === 'develop')!.subtasks![0].review?.status).toBe('approved');
    expect(view.publicWorkflow.stages.find(s => s.id === 'develop')!.subtasks![1].completed).toBe(false);
    expect(view.publicWorkflow.currentStageId).toBe('develop');
    await app.initialize();
    expect((await app.reports(target)).find(r => r.subtaskId === second.subtaskId)?.review.id).toBe(second.review.id);
    await app.reviewReport(target, second.subtaskId, { expectedReviewId: second.review.id, expectedRevision: second.review.developRevision, codeFingerprint: second.review.codeFingerprint, verdict: 'approved' });
    expect((await app.getFlow(target)).workflow.currentStageId).toBe('test');
  });
  it('does not republish replaced approved plans or reports during a later report approval', async () => {
    twoTasks = true;
    const { target, code } = await development(true); await app.setMapping(target.repoId, code);
    await outputAndApprove(target); await outputAndApprove(target);
    let view = await app.getFlow(target);
    await app.start(target, { stageId: 'develop', expectedRevision: view.currentStage.revision }); await app.whenIdle();
    const reports = await app.reports(target);
    const first = reports[0]; const second = reports[1];
    const store = (await app.centers.findSpec(target.specId)).store;
    const approvedPlan = await store.readArtifact(target, 'develop.md');
    await writeFile(join(store.flowPath(target), 'artifacts/develop.md'), '# Unreviewed replacement plan');
    await app.reviewReport(target, first.subtaskId, { expectedReviewId: first.review.id, expectedRevision: first.review.developRevision, codeFingerprint: first.review.codeFingerprint, verdict: 'approved' });
    view = await app.getFlow(target);
    expect(view.publicWorkflow.stages.find(s => s.id === 'develop')!.subtasks![0].review?.status).toBe('approved');
    expect(view.publicWorkflow.stages.find(s => s.id === 'develop')!.subtasks![1].completed).toBe(false);
    expect(view.publicWorkflow.currentStageId).toBe('develop');
    await app.initialize();
    expect((await app.reports(target)).find(r => r.subtaskId === second.subtaskId)?.review.id).toBe(second.review.id);
    await writeFile(join(store.flowPath(target), first.review.reportPath), '# Unreviewed replacement report');
    await app.reviewReport(target, second.subtaskId, { expectedReviewId: second.review.id, expectedRevision: second.review.developRevision, codeFingerprint: second.review.codeFingerprint, verdict: 'approved' });
    expect((await app.getFlow(target)).publicWorkflow.currentStageId).toBe('test');
    const git = new GitWorkspace(store, { home });
    expect(await git.git(['show', 'HEAD:' + store.flowRelativePath(target) + '/artifacts/develop.md'])).toBe(approvedPlan);
    expect(await git.git(['show', 'HEAD:' + store.flowRelativePath(target) + '/' + first.review.reportPath])).toBe(first.content);
  });
  it('refuses retry of a report publication after mapped source drift, then recovers the exact approval', async () => {
    const { target, code } = await development(true); await app.setMapping(target.repoId, code);
    await outputAndApprove(target); await outputAndApprove(target);
    const plan = await app.getFlow(target); await app.start(target, { stageId: 'develop', expectedRevision: plan.currentStage.revision }); await app.whenIdle();
    const report = (await app.reports(target))[0];
    const center = await app.centers.getCenter((await app.centers.findSpec(target.specId)).remoteId);
    const hook = join(center.url, 'hooks', 'pre-receive'); await writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await expect(app.reviewReport(target, report.subtaskId, { expectedReviewId: report.review.id, expectedRevision: report.review.developRevision, codeFingerprint: report.review.codeFingerprint, verdict: 'approved' })).rejects.toThrow(/push failed/i);
    const eventId = (await app.getFlow(target)).pendingApprovals[0].eventId;
    await writeFile(join(code, 'feature.ts'), 'changed after approval'); await rm(hook);
    await expect(app.retryApproval(target, eventId)).rejects.toThrow(/source changed/i);
    expect((await app.getFlow(target)).publicWorkflow.currentStageId).toBe('develop');
    await writeFile(join(code, 'feature.ts'), 'export const ready = true;\n');
    await app.retryApproval(target, eventId);
    expect((await app.getFlow(target)).workflow.currentStageId).toBe('test');
  });
  it('allows Dev to rebind after revised shared approvals despite retained local history', async () => {
    const { target, shared, code } = await development(true); await app.setMapping(target.repoId, code);
    await config.importCodingPresets((await app.centers.findSpec(target.specId)).remoteId, { schemaVersion: 1, repositories: [] });
    await app.reopen(shared, { stageId: 'requirements', expectedRevision: 0, comment: 'Refine contract' });
    await outputAndApprove(shared);
    await app.reopen(target, { stageId: 'design', expectedRevision: 0, comment: 'Use revised contract' });
    expect((await app.getFlow(target)).sharedStale).toBe(false);
    await app.start(target, { stageId: 'design', expectedRevision: 1 }); await app.whenIdle();
    expect((await app.getFlow(target)).currentStage.gate.status).toBe('pending_review');
  });
  it('a shared reopen invalidates Dev execution and handoff until an explicit rebase', async () => {
    const { target, shared, code } = await development(); await app.setMapping(target.repoId, code);
    const view = await app.getFlow(shared); await app.reopen(shared, { stageId: 'spec', expectedRevision: view.workflow.stages[0].revision, comment: 'Changed contract' });
    await expect(app.start(target, { stageId: 'design', expectedRevision: 0 })).rejects.toThrow(/shared/i);
    await expect(app.handoff(target)).rejects.toThrow(/shared/i); expect((await app.getFlow(target)).sharedStale).toBe(true);
  });
  it('persists phase-bound Start receipts across approval and restart', async () => {
    const { target, code } = await development(); await app.setMapping(target.repoId, code); await outputAndApprove(target);
    const decision = { stageId: 'develop' as const, expectedRevision: 0, expectedPhase: 'plan' as const, requestId: 'plan-start' };
    await app.start(target, decision); await app.whenIdle(); await app.approve(target, { stageId: 'develop', expectedRevision: 0 });
    await app.stop(); app = new WorkspaceApplication({ config, executor, agentSettings: new AgentSettingsStore(home), businessContext: noMaterialBusinessContext() }); await app.initialize();
    await app.start(target, decision); await app.whenIdle(); expect(turns).toHaveLength(4);
    await expect(app.start(target, { ...decision, requestId: 'new-stale-start' })).rejects.toThrow(/phase/i);
  });
  it('binds review to Markdown and structured acceptance criteria', async () => {
    const spec = await app.createSpec({ ticketId: 'DIGEST-1', title: 'Review snapshot' }); const target = { specId: spec.specId, scope: 'shared' as const };
    await app.start(target, { stageId: 'spec', expectedRevision: 0 }); await app.whenIdle();
    const artifact = await app.artifact(target, 'spec'); const decision = { stageId: 'spec' as const, expectedRevision: 0, expectedPhase: 'artifact' as const, expectedDigest: (artifact as any).digest };
    expect(decision.expectedDigest).toMatch(/^[a-f0-9]{64}$/);
    const store = (await app.centers.findSpec(spec.specId)).store; const state = await store.readFlow(target);
    await store.saveDraft(target, { ...state.draft!, workflowChanges: { ...state.draft!.workflowChanges, acceptanceCriteria: [{ id: 'changed', given: 'x', when: 'y', then: 'z' }] } });
    await expect(app.approve(target, decision)).rejects.toThrow(/digest|artifact.*changed/i);
    await expect(app.reject(target, { ...decision, comment: 'Retry' })).rejects.toThrow(/digest|artifact.*changed/i);
  });
  it('releases failed incomplete claims but preserves completed work and rejects old claims', async () => {
    twoTasks = true; const { target, code } = await development(); await app.setMapping(target.repoId, code); await outputAndApprove(target); await outputAndApprove(target);
    let old!: WorkspaceTurn;
    await app.stop(); app = new WorkspaceApplication({ config, businessContext: noMaterialBusinessContext(), executor: { available: async () => true, execute: async turn => { if (turn.task?.id === 'task-2') { old = turn; throw new Error('Agent failed'); } return executor.execute(turn); } } });
    await app.start(target, { stageId: 'develop', expectedRevision: 0 }); await app.whenIdle();
    const tasks = (await app.getFlow(target)).currentStage.subtasks!; expect(tasks[0].completed).toBe(true); expect(tasks[1].status).toBe('pending'); expect(tasks[1].claimId).toBeUndefined();
    await expect(app.completeTask(target, old.authority, 'task-2', old.task!.claimId!, { summary: 'Late', files: [] })).rejects.toThrow(/authority/i);
  });
  it('releases abandoned claims on restart while retaining completed tasks', async () => {
    twoTasks = true; const { target, code } = await development(); await app.setMapping(target.repoId, code); await outputAndApprove(target); await outputAndApprove(target);
    const store = (await app.centers.findSpec(target.specId)).store;
    const git = new GitWorkspace(store, { home }); const draft = await git.beginDraft(target, 0, 'develop');
    const stage = (await store.readFlow(target)).effective.stages.find(s => s.id === 'develop')!;
    stage.subtasks![0].completed = true; stage.subtasks![0].status = 'done';
    stage.subtasks![1].status = 'running'; stage.subtasks![1].claimId = 'abandoned';
    await store.saveDraft(target, { ...draft, changedStages: { develop: stage } });
    await store.saveRuntime(target, { status: 'running', runId: 'crashed', pid: 2147483647, stageId: 'develop', revision: 0, phase: 'implementation', claims: { 'task-2': 'abandoned' } });
    await app.initialize(); const view = await app.getFlow(target);
    expect(view.execution.status).toBe('interrupted'); expect(view.currentStage.subtasks![0].completed).toBe(true);
    expect(view.currentStage.subtasks![1].status).toBe('pending'); expect(view.currentStage.subtasks![1].claimId).toBeUndefined();
    await expect(app.completeTask(target, { runId: 'crashed', stageId: 'develop', revision: 0, phase: 'implementation' }, 'task-2', 'abandoned', { summary: 'Late' })).rejects.toThrow(/authority/i);
  });
  it('validates reopen before abort and accepts only one scoped submission', async () => {
    let release!: (value: { content: string }) => void; let active!: WorkspaceTurn;
    await app.stop(); app = new WorkspaceApplication({ config, businessContext: noMaterialBusinessContext(), executor: { available: async () => true, execute: turn => { active = turn; return new Promise(resolve => { release = resolve; }); } } });
    const spec = await app.createSpec({ ticketId: 'ONCE-1', title: 'Single submission' }); const target = { specId: spec.specId, scope: 'shared' as const };
    await app.start(target, { stageId: 'spec', expectedRevision: 0 }); await waitFor(() => !!release);
    try {
      await expect(app.reopen(target, { stageId: 'spec', expectedRevision: 99 })).rejects.toThrow(/revision/i); expect(active.signal.aborted).toBe(false);
      await app.recordOutput(target, active.authority, { content: '# Scoped submission' });
      await expect(app.recordOutput(target, active.authority, { content: '# Replacement' })).rejects.toThrow(/submitted|authority|review/i);
    } finally { release({ content: '# Late executor' }); await app.whenIdle(); }
    expect(parseReferences((await app.artifact(target, 'spec')).content).body).toBe('# Scoped submission'); expect((await app.getFlow(target)).execution.status).toBe('waiting_review');
  });
  it('pauses with exact authority and lets a new run survive the old executor finalizer', async () => {
    const active: Array<{ turn: WorkspaceTurn; release: (result: { content: string }) => void }> = [];
    await app.stop(); app = new WorkspaceApplication({ config, businessContext: noMaterialBusinessContext(), executor: { available: async () => true, execute: turn => new Promise(resolve => active.push({ turn, release: resolve })) } });
    const spec = await app.createSpec({ ticketId: 'PAUSE-1', title: 'Pause' }); const target = { specId: spec.specId, scope: 'shared' as const };
    await app.start(target, { stageId: 'spec', expectedRevision: 0 }); await waitFor(() => active.length === 1);
    try {
      const decision = { stageId: 'spec' as const, expectedRevision: 0, expectedPhase: 'artifact' as const, expectedRunId: active[0].turn.authority.runId };
      await expect(app.pause(target, { ...decision, expectedRunId: 'wrong-run' })).rejects.toThrow(/authority/i); expect(active[0].turn.signal.aborted).toBe(false);
      await app.pause(target, decision); expect(active[0].turn.signal.aborted).toBe(true);
      expect((await app.getFlow(target)).currentStage.revision).toBe(0);
      await app.start(target, { stageId: 'spec', expectedRevision: 0, expectedPhase: 'artifact', requestId: 'resume' });
      active[0].release({ content: '# Late' }); await waitFor(() => active.length === 2);
      expect((await app.getFlow(target)).execution.runId).toBe(active[1].turn.authority.runId);
    } finally { for (const item of active) item.release({ content: '# Current' }); await app.whenIdle(); }
    expect(parseReferences((await app.artifact(target, 'spec')).content).body).toBe('# Current');
  });
  it('publishes the reviewed bytes even when the worktree artifact changes during publication', async () => {
    const spec = await app.createSpec({ ticketId: 'FREEZE-1', title: 'Freeze bytes' }); const target = { specId: spec.specId, scope: 'shared' as const };
    await app.start(target, { stageId: 'spec', expectedRevision: 0 }); await app.whenIdle(); const artifact = await app.artifact(target, 'spec');
    const store = (await app.centers.findSpec(spec.specId)).store; const original = GitWorkspace.prototype.approve;
    GitWorkspace.prototype.approve = async function(target, request) { await writeFile(join(this.store.flowPath(target), 'artifacts/spec.md'), '# Replacement'); return original.call(this, target, request); };
    try { await app.approve(target, { stageId: 'spec', expectedRevision: 0, expectedPhase: 'artifact', expectedDigest: artifact.digest }); }
    finally { GitWorkspace.prototype.approve = original; }
    const git = new GitWorkspace(store, { home });
    expect(await git.git(['show', 'HEAD:' + store.flowRelativePath(target) + '/artifacts/spec.md'])).toBe(artifact.content);
  });
  it('rejects report approval when the reviewed report bytes have changed', async () => {
    const { target, code } = await development(); await app.setMapping(target.repoId, code); await outputAndApprove(target); await outputAndApprove(target);
    await app.start(target, { stageId: 'develop', expectedRevision: 0 }); await app.whenIdle(); const report = (await app.reports(target))[0];
    const store = (await app.centers.findSpec(target.specId)).store; await writeFile(join(store.flowPath(target), report.review.reportPath), '# Changed report');
    await expect(app.reviewReport(target, report.subtaskId, { expectedRevision: 0, expectedReviewId: report.review.id, codeFingerprint: report.review.codeFingerprint, expectedDigest: report.digest, verdict: 'approved' })).rejects.toThrow(/digest/i);
  });
  it('does not let an artifact rework Start cross a concurrently approved DEVELOP plan', async () => {
    const { target, code } = await development(); await app.setMapping(target.repoId, code); await outputAndApprove(target);
    await app.start(target, { stageId: 'develop', expectedRevision: 0 }); await app.whenIdle();
    const start = app.start.bind(app); const implementationTurns = turns.filter(t => t.phase === 'implementation').length;
    app.start = async (target, decision) => {
      app.start = start;
      // Another explicit user action wins the boundary between review mutation and auto-rework dispatch.
      await start(target, { stageId: 'develop', expectedRevision: 1, expectedPhase: 'plan', requestId: 'concurrent-plan' }); await app.whenIdle();
      await app.approve(target, { stageId: 'develop', expectedRevision: 1 });
      return start(target, decision);
    };
    await expect(app.reject(target, { stageId: 'develop', expectedRevision: 0, comment: 'Revise the plan' })).rejects.toThrow(/phase/i);
    await app.whenIdle(); expect(turns.filter(t => t.phase === 'implementation')).toHaveLength(implementationTurns);
  });
  it('recovers missing reports after completed tasks without implementing them again', async () => {
    const { target, code } = await development(); await app.setMapping(target.repoId, code); await outputAndApprove(target); await outputAndApprove(target);
    await app.start(target, { stageId: 'develop', expectedRevision: 0 }); await app.whenIdle();
    const store = (await app.centers.findSpec(target.specId)).store; const state = await store.readFlow(target); const stage = state.effective.stages.find(s => s.id === 'develop')!;
    stage.subtasks![0].review = undefined;
    await store.saveDraft(target, { ...state.draft!, changedStages: { ...state.draft!.changedStages, develop: stage } });
    await store.saveRuntime(target, { status: 'interrupted', claims: {} });
    const before = turns.length; const view = await app.getFlow(target); expect(view.phase).toBe('implementation');
    await app.start(target, { stageId: 'develop', expectedRevision: 0, expectedPhase: view.phase, requestId: 'recover-report' }); await app.whenIdle();
    expect(turns).toHaveLength(before); expect((await app.reports(target))[0].review.status).toBe('pending_review'); expect((await app.getFlow(target)).phase).toBe('reports');
  });
  it('registry writes preserve mapping records regardless of legacy registration order', async () => {
    const registry = new RepoRegistry(); await writeFile(join(home, 'registry.json'), JSON.stringify({ developmentPaths: { stable: '/mapped' } }));
    const repo = await registry.add(home); expect(JSON.parse(await readFile(join(home, 'registry.json'), 'utf8')).developmentPaths).toEqual({ stable: '/mapped' });
    expect((await registry.list())[0].id).toBe(repo.id); await registry.remove(repo.id);
    expect(JSON.parse(await readFile(join(home, 'registry.json'), 'utf8')).developmentPaths.stable).toBe('/mapped');
  });
  it('preserves bugfix skip rules and allows Dev after its single shared approval', async () => {
    const spec = await app.createSpec({ ticketId: 'BUG-1', title: 'Fix', workflowKind: 'bugfix' });
    const target = { specId: spec.specId, scope: 'shared' as const }; await outputAndApprove(target);
    const flow = await app.getFlow(target); expect(flow.workflow.stages[1].skipped).toBe(true);
    expect(flow.workflow.sharedVersion).toBeTruthy(); expect(flow.execution.status).toBe('completed'); expect(turns).toHaveLength(1);
  });
  it('approves earlier-stage rework after a downstream revision with independent stage tokens', async () => {
    const spec = await app.createSpec({ ticketId: 'REV-1', title: 'Revision sequence' }); const target = { specId: spec.specId, scope: 'shared' as const };
    await outputAndApprove(target); await outputAndApprove(target);
    await app.reopen(target, { stageId: 'requirements', expectedRevision: 0, comment: 'Revise requirements' }); await outputAndApprove(target);
    await app.reopen(target, { stageId: 'spec', expectedRevision: 0, comment: 'Revise scope' });
    await outputAndApprove(target);
    const view = await app.getFlow(target); expect(view.workflow.revision).toBe(2); expect(view.workflow.currentStageId).toBe('requirements');
    await outputAndApprove(target); expect((await app.getFlow(target)).execution.status).toBe('completed');
  });
  it('does not treat local history-only shared state as an unpublished contract revision', async () => {
    const { target, shared, code } = await development(); await app.setMapping(target.repoId, code);
    const item = await app.centers.findSpec(target.specId); const git = new (await import('./git.js')).GitWorkspace(item.store, { home });
    const draft = await git.beginDraft(shared, 0, 'requirements');
    const history = await item.store.saveLocalHistory(shared, 'requirements', 0, { comment: 'Historical note' });
    await item.store.saveDraft(shared, { ...draft, historyRefs: [history] });
    expect((await app.getFlow(target)).sharedStale).toBe(false);
  });
  it('Reject reruns only the current revision and preserves review history locally', async () => {
    const spec = await app.createSpec({ ticketId: 'REDO-1', title: 'Redo' }); const target = { specId: spec.specId, scope: 'shared' as const };
    await app.start(target, { stageId: 'spec', expectedRevision: 0 }); await app.whenIdle();
    await app.reject(target, { stageId: 'spec', expectedRevision: 0, comment: 'Add the missing scenario' }); await app.whenIdle();
    const flow = await app.getFlow(target); expect(turns.map(turn => turn.stageId)).toEqual(['spec', 'spec']); expect(flow.currentStage.revision).toBe(1);
    expect((await app.history(target)).localComments[0].comment).toBe('Add the missing scenario'); expect(flow.workflow.stages[1].artifact).toBeUndefined();
  });
  it('reopen revokes authority so late output cannot mutate a newer revision', async () => {
    let release!: (value: { content: string }) => void;
    const waiting: WorkspaceExecutor = { available: async () => true, execute: () => new Promise(resolve => { release = resolve; }) };
    await app.stop(); app = new WorkspaceApplication({ config, executor: waiting, agentSettings: new AgentSettingsStore(home), events: new EventBus(), businessContext: noMaterialBusinessContext() });
    const spec = await app.createSpec({ ticketId: 'LATE-1', title: 'Late output' }); const target = { specId: spec.specId, scope: 'shared' as const };
    await app.start(target, { stageId: 'spec', expectedRevision: 0 });
    await new Promise<void>(resolve => { const poll = setInterval(() => { if (release) { clearInterval(poll); resolve(); } }, 10); });
    const runtime = (await app.centers.findSpec(spec.specId)).store; const old = (await runtime.readFlow(target)).runtime!;
    await app.reopen(target, { stageId: 'spec', expectedRevision: 0, comment: 'New requirements' });
    release({ content: '# Late output' }); await app.whenIdle();
    expect((await app.getFlow(target)).currentStage.artifact).toBeUndefined();
    await expect(app.recordOutput(target, { runId: old.runId!, stageId: 'spec', revision: 0, phase: 'artifact' }, { content: '# Forged' })).rejects.toThrow(/authority/i);
  });
  it('records actual TEST and BUILD evidence outside source and keeps every approval idle', async () => {
    const { target, code } = await development(true); await app.setMapping(target.repoId, code);
    const { remoteId } = await app.centers.findSpec(target.specId); await config.mutate(c => { c.centers.find(center => center.remoteId === remoteId)!.url = 'https://github.com/team/specs.git'; });
    await mkdir(join(code, '.specflow')); await writeFile(join(code, '.specflow', 'checks.json'), JSON.stringify({ test: { command: process.execPath, args: ['-e', "const fs=require('fs');fs.mkdirSync('coverage',{recursive:true});fs.writeFileSync('coverage/summary.json',JSON.stringify({total:{lines:{pct:90,total:10,covered:9}}}));console.log('actual tests')"], coverageReport: 'coverage/summary.json' }, build: { command: process.execPath, args: ['-e', "console.log('actual build')"] } }));
    await outputAndApprove(target); await outputAndApprove(target); let flow = await app.getFlow(target); await app.start(target, { stageId: 'develop', expectedRevision: flow.currentStage.revision }); await app.whenIdle();
    const report = (await app.reports(target))[0]; await app.reviewReport(target, report.subtaskId, { expectedReviewId: report.review.id, expectedRevision: report.review.developRevision, codeFingerprint: report.review.codeFingerprint, verdict: 'approved' });
    await outputAndApprove(target); flow = await app.getFlow(target); expect(flow.workflow.currentStageId).toBe('build'); expect(flow.execution.status).toBe('ready');
    const store = (await app.centers.findSpec(target.specId)).store; const testStage = flow.workflow.stages.find(stage => stage.id === 'test')!;
    expect(testStage.evidence?.coverage).toBe(0.9); expect(await readFile(store.localPath(target, 'check-output/test/' + testStage.evidence!.runId + '.log'), 'utf8')).toContain('actual tests');
    expect(await readFile(join(store.flowPath(target), 'evidence/test-' + testStage.evidence!.runId + '.json'), 'utf8')).not.toContain('check-output');
    expect(await stat(join(code, '.specflow', 'evidence')).catch(() => null)).toBeNull();
    await app.whenIdle(); expect(jiraStatusCalls).toEqual(['In Progress']);
    await outputAndApprove(target); await app.whenIdle(); expect((await app.getFlow(target)).workflow.currentStageId).toBe('deploy');
    expect(jiraStatusCalls).toEqual(['In Progress', 'In Review']);
    expect((await store.listIntents(target)).find(intent => intent.stageId === 'build')?.jiraMilestoneTracking).toBe(true);
    await app.initialize(); await app.whenIdle(); expect(jiraStatusCalls).toEqual(['In Progress', 'In Review']);
  });

  it('recovers interrupted runtime without issuing new Start authority', async () => {
    const spec = await app.createSpec({ ticketId: 'RECOVER-1', title: 'Recover' }); const target = { specId: spec.specId, scope: 'shared' as const };
    const store = (await app.centers.findSpec(spec.specId)).store;
    await store.saveRuntime(target, { status: 'running', pid: 2147483647, runId: 'old-run', stageId: 'spec', revision: 0, phase: 'artifact', claims: { task: 'claim' } });
    await app.initialize(); const view = await app.getFlow(target); expect(view.execution.status).toBe('interrupted'); expect(view.execution.runId).toBeUndefined(); expect(turns).toHaveLength(0);
  });
  it('legacy import preserves originals, skip rules and approved history without auto-run', async () => {
    const { StageMachine } = await import('../core/stage-machine.js'); const { SpecStore } = await import('../core/spec-store.js');
    const source = join(home, 'legacy'); await mkdir(source); const legacyStore = new SpecStore();
    const legacy = new StageMachine().createSpec({ ticketId: 'IMPORT-1', title: 'Imported', workflowKind: 'bugfix', autoRun: true });
    const artifact = await legacyStore.writeArtifact(source, legacy.ticketId, 'spec', 0, '# Accepted legacy spec', legacy.specPath);
    legacy.stages[0].artifact = artifact.artifact; legacy.stages[0].gate = { status: 'approved', approvedRevision: 0 }; legacy.stages[0].aiStatus = 'done'; legacy.currentStageId = 'develop';
    legacy.gateHistory.push({ stageId: 'spec', revision: 0, from: 'pending_review', to: 'approved', at: new Date().toISOString(), actor: 'human' });
    await legacyStore.transaction(source, legacy.ticketId, async () => legacy);
    const before = JSON.stringify(await legacyStore.read(source, legacy.ticketId));
    const imported = await app.importLegacy({ repoPath: source, ticketId: legacy.ticketId });
    expect(imported.shared.workflow.stages[1].skipped).toBe(true); expect(imported.shared.workflow.approvals).toHaveLength(1); expect(imported.shared.execution.status).toBe('completed'); expect(turns).toHaveLength(0);
    expect(JSON.stringify(await legacyStore.read(source, legacy.ticketId))).toBe(before);
  });

});

async function waitFor(predicate: () => boolean) { for (let i = 0; i < 200 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 10)); if (!predicate()) throw new Error('Executor did not start'); }
