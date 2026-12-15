import { readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { fingerprint } from '../core/check-runner.js';
import { JiraWritebackError, type JiraWriteFailure, type JiraWritebackIdentity } from '../integrations/jira.js';
import { MILESTONE_RANK, selectMilestoneDestination, statusRank, type JiraIssueStatus, type JiraMilestone, type JiraStatusMapping, type JiraStatusWorkflow } from '../integrations/jira-status.js';
import type { SpecCenterService } from './centers.js';
import type { ApprovalIntent, FlowTarget } from './models.js';
import { flowComplete } from './flow-engine.js';
import { digestOf, evaluateDelivery, humanApproval, type DeliveryRepository, type DeliveryEvaluation } from './delivery-readiness.js';
import { readJson, writeJson } from './io.js';
import type { JiraCommentsBinding, WorkspaceJiraComments } from './jira-comments.js';
export interface JiraMilestonesClient { writebackIdentity(): Promise<JiraWritebackIdentity>; statusWorkflow(key: string, expected: JiraWritebackIdentity): Promise<JiraStatusWorkflow>; transitionStatus(key: string, destination: string, fromStatus: string, expected: JiraWritebackIdentity, beforeSend?: () => Promise<void>): Promise<JiraIssueStatus> }
export const JiraMappingSchema = z.object({ progress: z.string().trim().min(1).max(200).optional(), review: z.string().trim().min(1).max(200).optional(), done: z.string().trim().min(1).max(200).optional() }).strict();
const EvidenceUrl = z.string().url().max(2000).refine(value => { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password; }, 'Use an HTTPS delivery evidence link without credentials.');
export const DeliveryAcceptanceSchema = z.object({ expectedDigest: z.string().regex(/^[a-f0-9]{64}$/), requestId: z.string().min(1).max(200), accepted: z.literal(true), deliveries: z.array(z.object({ repoId: z.string().min(1), evidenceUrl: EvidenceUrl }).strict()).min(1, 'Provide delivery evidence for every configured repository.') }).strict();
export type DeliveryAcceptanceInput = z.infer<typeof DeliveryAcceptanceSchema>;
interface ImplementationStart { runId: string; repoId: string; sharedVersion: string; designRevision: number; developRevision: number; designApprovalId: string; planApprovalId: string; at: string }
export interface DeliveryAcceptance { id: string; requestId: string; inputDigest: string; token: string; actor: 'human'; at: string; deliveries: Array<{ repoId: string; evidenceUrl: string; source: string; buildRunId: string; buildApprovalId: string }> }
interface Tracking { enabledAt: string; starts: ImplementationStart[]; mapping: JiraStatusMapping; acceptance: DeliveryAcceptance | null; acceptedRequests: Record<string, DeliveryAcceptance> }
export interface JiraMilestoneJob { id: string; specId: string; milestone: JiraMilestone; token: string; binding: JiraCommentsBinding; destination?: string; status: 'pending' | 'running' | 'succeeded' | 'superseded' | JiraWriteFailure; attempts: number; createdAt: string; updatedAt: string; ownerPid?: number; actualStatus?: JiraIssueStatus; error?: string }
export interface JiraMilestonesState { binding: JiraCommentsBinding | null; unavailableReason?: string; digest: string; delivery: DeliveryEvaluation; progressEligible: boolean; mapping: JiraStatusMapping; acceptance: (DeliveryAcceptance & { current: boolean }) | null; jobs: JiraMilestoneJob[]; error?: string }
const identityOf = (binding: JiraCommentsBinding): JiraWritebackIdentity | undefined => binding.profileId && binding.instanceId && binding.connectionId ? { profileId: binding.profileId, instanceId: binding.instanceId, connectionId: binding.connectionId } : undefined;
const emptyTracking = (): Tracking => ({ enabledAt: new Date().toISOString(), starts: [], mapping: {}, acceptance: null, acceptedRequests: {} });

/** Host-local human delivery state and parent-ticket outbox; never supplied to Agent context. */
export class WorkspaceJiraMilestones {
  private pending?: Promise<void>; private requested = false; private stopped = false; private timer?: ReturnType<typeof setInterval>; private active = new Set<string>();
  constructor(private readonly centers: SpecCenterService, private readonly comments: WorkspaceJiraComments, private readonly client: Pick<JiraMilestonesClient, 'writebackIdentity'> & Partial<JiraMilestonesClient>, private readonly changed: (target: FlowTarget) => void = () => {}) {}
  private target(specId: string): FlowTarget { return { specId, scope: 'shared' }; }
  private async path(specId: string, name: string) { return (await this.centers.findSpec(specId)).store.localPath(this.target(specId), 'jira-milestones/' + name); }
  private async tracking(specId: string) { return readJson<Tracking | null>(await this.path(specId, 'tracking.json'), null); }
  private async jobs(specId: string): Promise<JiraMilestoneJob[]> {
    const dir = await this.path(specId, 'jobs'); const files = await readdir(dir).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error; });
    const result: JiraMilestoneJob[] = [];
    for (const file of files.filter(name => /^[a-f0-9]{64}\.json$/.test(name))) { const job = await readJson<JiraMilestoneJob | null>(join(dir, file), null); if (job) result.push(job); }
    return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  private async saveJob(job: JiraMilestoneJob) { await writeJson(await this.path(job.specId, 'jobs/' + job.id + '.json'), { ...job, updatedAt: new Date().toISOString() }); this.changed(this.target(job.specId)); }
  private async snapshot(specId: string) {
    const item = await this.centers.findSpec(specId); const target = this.target(specId); const shared = await item.store.readFlow(target); const config = await this.centers.config.read();
    const ids = item.remoteId === 'local' ? config.codingRepositories.filter(repo => repo.sources.includes('local')).map(repo => repo.repoId) : (await this.centers.getCenter(item.remoteId)).codingRepoIds;
    const repositories: DeliveryRepository[] = [];
    for (const repoId of [...new Set(ids)].sort()) {
      const repo = config.codingRepositories.find(repo => repo.repoId === repoId);
      const input: DeliveryRepository = { repoId, name: repo?.name ?? repoId, url: repo?.url };
      const dev: FlowTarget = { specId, scope: 'dev', repoId };
      try {
        const state = await item.store.readFlow(dev); input.workflow = state.effective; input.publicWorkflow = state.workflow; input.running = state.runtime?.status === 'running';
        input.pendingPublication = state.remoteState?.missing || !!state.draft?.conflict || (await item.store.listIntents(dev)).some(intent => intent.status !== 'complete');
        try { input.source = await fingerprint(await this.centers.config.validateDevelopmentPath(repoId)); } catch { input.unavailableReason = 'Map this repository to a valid local coding checkout.'; }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && (error as Error).message !== 'Flow not found') throw error; }
      repositories.push(input);
    }
    const draft = shared.draft;
    const sharedBlocked = !!shared.remoteState?.missing || !!draft && (!!Object.keys(draft.changedStages).length || !!Object.keys(draft.workflowChanges ?? {}).length || !!draft.artifactRefs?.length || !!draft.deletedArtifacts?.length || !!draft.conflict) || (await item.store.listIntents(target)).some(intent => intent.status !== 'complete');
    const delivery = evaluateDelivery(shared.workflow, sharedBlocked, repositories, item.metadata.workflowKind);
    const destination = await this.comments.state(target); const tracking = await this.tracking(specId);
    let unavailableReason = destination.unavailableReason;
    if (item.metadata.workflowKind === 'documentation') unavailableReason = 'Documentation workflows publish approval comments; coding status milestones do not apply.';
    const progress = !sharedBlocked && flowComplete(shared.workflow) && tracking?.starts.find(start => start.sharedVersion === shared.workflow.sharedVersion && repositories.some(repo => {
      const flow = repo.workflow; const published = repo.publicWorkflow;
      const design = flow?.stages.find(s => s.id === 'design'); const designValid = item.metadata.workflowKind === 'bugfix' && design?.skipped && published?.stages.find(s => s.id === 'design')?.skipped && start.designApprovalId === 'skipped' || design?.gate.status === 'approved' && published?.approvals.some(record => record.eventId === start.designApprovalId);
      return repo.repoId === start.repoId && flow && published && !repo.pendingPublication && flow.sharedVersion === start.sharedVersion && design?.revision === start.designRevision && designValid && flow.stages.find(s => s.id === 'develop')?.revision === start.developRevision && flow.stages.find(s => s.id === 'develop')?.gate.status === 'approved' && published.approvals.some(record => record.eventId === start.planApprovalId);
    }));
    const scopeToken = digestOf([shared.workflow.sharedVersion, repositories.map(repo => [repo.repoId, repo.url])]);
    return { item, tracking, delivery, binding: destination.binding, unavailableReason, progressToken: progress ? digestOf([scopeToken, progress.runId]) : undefined, digest: digestOf([delivery.acceptanceToken, destination.binding?.version, unavailableReason]) };
  }
  async state(specId: string): Promise<JiraMilestonesState> {
    const data = await this.snapshot(specId); const acceptance = data.tracking?.acceptance;
    return { binding: data.binding, unavailableReason: data.unavailableReason, digest: data.digest, delivery: data.delivery, progressEligible: !!data.progressToken, mapping: data.tracking?.mapping ?? {}, acceptance: acceptance ? { ...acceptance, current: data.delivery.acceptanceEligible && acceptance.token === data.delivery.acceptanceToken } : null, jobs: await this.jobs(specId), error: await readJson<string | undefined>(await this.path(specId, 'error.json'), undefined) };
  }
  /** Called only with the persisted authority issued by Dashboard Start. Caller holds lifecycle lock. */
  async recordStarted(target: FlowTarget, runId: string): Promise<void> {
    if (target.scope !== 'dev') return; const item = await this.centers.findSpec(target.specId); const state = await item.store.readFlow(target); const runtime = state.runtime; const flow = state.workflow;
    if (runtime?.status !== 'running' || runtime.runId !== runId || runtime.stageId !== 'develop' || runtime.phase !== 'implementation' || runtime.revision !== flow.stages.find(stage => stage.id === 'develop')?.revision) throw new Error('Implementation milestone requires persisted Start authority.');
    const design = flow.stages.find(stage => stage.id === 'design'); const plan = flow.stages.find(stage => stage.id === 'develop'); const designApproval = humanApproval(flow, 'design'); const planApproval = humanApproval(flow, 'develop');
    const designSkipped = item.metadata.workflowKind === 'bugfix' && design?.skipped;
    if (!design || (!designSkipped && (!designApproval || design.gate.status !== 'approved')) || !planApproval || plan?.gate.status !== 'approved' || !flow.sharedVersion || (await item.store.listIntents(target)).some(intent => intent.status !== 'complete')) throw new Error('Publish applicable human DESIGN and DEVELOP plan approvals before implementation.');
    const tracking = await this.tracking(target.specId) ?? emptyTracking();
    if (!tracking.starts.some(start => start.runId === runId && start.repoId === target.repoId)) tracking.starts.push({ runId, repoId: target.repoId, sharedVersion: flow.sharedVersion, designRevision: design.revision, developRevision: plan.revision, designApprovalId: designSkipped ? 'skipped' : designApproval!.eventId, planApprovalId: planApproval.eventId, at: new Date().toISOString() });
    await writeJson(await this.path(target.specId, 'tracking.json'), tracking); await this.reconcileUnlocked(target.specId);
  }
  async afterPublication(intent: ApprovalIntent): Promise<void> {
    if (intent.status !== 'complete') return;
    try { await this.reconcileUnlocked(intent.target.specId, intent.jiraMilestoneTracking === true); }
    catch { await writeJson(await this.path(intent.target.specId, 'error.json'), 'Approval is published; Jira milestone queue needs recovery. Refresh milestone synchronization.').catch(() => {}); this.changed(this.target(intent.target.specId)); }
  }
  async reconcile(specId: string, enroll = false) { await this.centers.config.locks.withLifecycle('reconcile-jira-milestones', () => this.reconcileUnlocked(specId, enroll)); }
  private async markedPublication(specId: string) {
    const { store } = await this.centers.findSpec(specId);
    for (const target of (await store.listFlows()).filter(target => target.specId === specId)) if ((await store.listIntents(target)).some(intent => intent.status === 'complete' && intent.jiraMilestoneTracking === true)) return true;
    return false;
  }
  private async reconcileUnlocked(specId: string, enroll = false) {
    let data = await this.snapshot(specId); if (data.unavailableReason || !data.binding) return;
    if (!data.tracking && (enroll || await this.markedPublication(specId))) { await writeJson(await this.path(specId, 'tracking.json'), emptyTracking()); data = await this.snapshot(specId); }
    if (!data.tracking || !data.binding) return;
    const binding = data.binding;
    const candidates: Array<[JiraMilestone, string | undefined]> = [['progress', data.progressToken], ['review', data.delivery.ready ? data.delivery.readyToken : undefined], ['done', data.delivery.acceptanceEligible && data.tracking.acceptance?.token === data.delivery.acceptanceToken ? data.tracking.acceptance.id : undefined]];
    for (const [milestone, token] of candidates) {
      if (!token) continue; const id = digestOf([specId, binding.version, milestone, token]); const path = await this.path(specId, 'jobs/' + id + '.json');
      if (await readJson(path, null)) continue; const now = new Date().toISOString();
      await this.saveJob({ id, specId, milestone, token, binding: structuredClone(binding), status: 'pending', attempts: 0, createdAt: now, updatedAt: now });
    }
    await writeJson(await this.path(specId, 'error.json'), null); this.wake();
  }
  async accept(specId: string, raw: DeliveryAcceptanceInput): Promise<JiraMilestonesState> {
    const input = DeliveryAcceptanceSchema.parse(raw);
    await this.centers.config.locks.withLifecycle('human-delivery-acceptance', async () => {
      const data = await this.snapshot(specId); const tracking = data.tracking ?? emptyTracking(); const requestKey = digestOf(input.requestId); const previous = tracking.acceptedRequests[requestKey];
      if (previous) { if (previous.inputDigest !== digestOf(input)) throw new Error('Acceptance request was already used for different evidence.'); return; }
      if (input.expectedDigest !== data.digest) throw new Error('Source, scope or approved versions changed. Reload delivery acceptance.');
      if (data.unavailableReason || !data.binding || !data.delivery.acceptanceEligible) throw new Error('Every configured coding repository must finish current approvals and checks before delivery acceptance.');
      const repos = data.delivery.repositories;
      if (input.deliveries.length !== repos.length || new Set(input.deliveries.map(delivery => delivery.repoId)).size !== repos.length || repos.some(repo => !input.deliveries.some(delivery => delivery.repoId === repo.repoId))) throw new Error('Provide delivery evidence for every configured repository.');
      const acceptance: DeliveryAcceptance = { id: digestOf([specId, requestKey, data.delivery.acceptanceToken]), requestId: input.requestId, inputDigest: digestOf(input), token: data.delivery.acceptanceToken, actor: 'human', at: new Date().toISOString(), deliveries: input.deliveries.map(delivery => { const repo = repos.find(item => item.repoId === delivery.repoId)!; return { ...delivery, source: repo.source!, buildRunId: repo.buildRunId!, buildApprovalId: repo.buildApprovalId! }; }) };
      tracking.acceptance = acceptance; tracking.acceptedRequests[requestKey] = acceptance; await writeJson(await this.path(specId, 'tracking.json'), tracking); await this.reconcileUnlocked(specId); this.changed(this.target(specId));
    }); return this.state(specId);
  }
  async map(specId: string, raw: JiraStatusMapping) {
    const mapping = JiraMappingSchema.parse(raw);
    if (new Set(Object.values(mapping).map(name => name.toLowerCase())).size !== Object.keys(mapping).length) throw new Error('Each milestone must map to a distinct Jira destination.');
    await this.centers.config.locks.withLifecycle('map-jira-milestones', async () => { const tracking = await this.tracking(specId) ?? emptyTracking(); tracking.mapping = mapping; await writeJson(await this.path(specId, 'tracking.json'), tracking); this.changed(this.target(specId)); });
    return this.state(specId);
  }
  async workflow(specId: string) {
    const data = await this.snapshot(specId); if (!data.binding || !this.client.statusWorkflow) throw new JiraWritebackError('blocked', 'Configure Jira status tools in the default Agent.');
    const identity = identityOf(data.binding) ?? await this.client.writebackIdentity(); return this.client.statusWorkflow(data.binding.issueKey, identity);
  }
  async retry(specId: string, id: string) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid milestone job ID.');
    await this.centers.config.locks.withLifecycle('retry-jira-milestone', async () => { const path = await this.path(specId, 'jobs/' + id + '.json'); const job = await readJson<JiraMilestoneJob | null>(path, null);
      if (!job || !['blocked', 'auth_required', 'retryable'].includes(job.status)) throw new Error('Cannot retry successful, superseded or uncertain Jira transitions.');
      await this.saveJob({ ...job, status: 'pending', error: undefined });
    }); this.wake(); return this.state(specId);
  }
  private async specs() { return (await this.centers.listSpecs()).map(spec => spec.metadata.specId); }
  async recover() {
    await this.centers.config.locks.withLifecycle('recover-jira-milestones', async () => {
      for (const specId of await this.specs()) {
        const jobs = await this.jobs(specId); if (!jobs.length && !await this.tracking(specId) && !await this.markedPublication(specId)) continue;
        for (const job of jobs) if (job.status === 'running' && !this.active.has(job.id)) {
          let alive = false; if (job.ownerPid && job.ownerPid !== process.pid) try { process.kill(job.ownerPid, 0); alive = true; } catch (error) { alive = (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
          if (!alive) await this.saveJob({ ...job, status: 'uncertain', ownerPid: undefined, error: 'Previous transition was interrupted. Check Jira; replay is disabled.' });
        }
        await this.reconcileUnlocked(specId);
      }
    }); this.wake();
  }
  private wake() {
    if (this.stopped) return; this.requested = true; if (this.pending) return;
    this.pending = (async () => { do { this.requested = false; await this.drain(); } while (this.requested && !this.stopped); })().catch(() => {}).finally(() => { this.pending = undefined; if (this.requested && !this.stopped) this.wake(); });
  }
  start() { this.stopped = false; if (!this.timer) { this.timer = setInterval(() => { if (!this.stopped) void this.recover().catch(() => {}); }, 5000); this.timer.unref(); } this.wake(); }
  async stop() { this.stopped = true; clearInterval(this.timer); this.timer = undefined; await this.whenIdle(); }
  async whenIdle() { while (this.pending) await this.pending; }
  private async drain() {
    for (const specId of await this.specs()) {
      for (const candidate of (await this.jobs(specId)).filter(job => job.status === 'pending').sort((a, b) => MILESTONE_RANK[b.milestone] - MILESTONE_RANK[a.milestone])) {
        if (this.stopped) return;
        await this.centers.config.locks.withLifecycle('dispatch-jira-milestone', async () => {
          const key = createHash('sha256').update(candidate.binding.issueKey).digest('hex');
          try { await this.centers.config.locks.withLock('flow', join(this.centers.config.home, 'jira-comments', key), 'write-jira-milestone', () => this.execute(candidate)); } catch { /* Other comment/status worker owns this issue. Leave it pending. */ }
        });
      }
    }
  }
  private async execute(candidate: JiraMilestoneJob) {
    const job = await readJson<JiraMilestoneJob | null>(await this.path(candidate.specId, 'jobs/' + candidate.id + '.json'), null); if (!job || job.status !== 'pending') return;
    const data = await this.snapshot(job.specId);
    const currentToken = job.milestone === 'progress' ? data.progressToken : job.milestone === 'review' ? data.delivery.ready ? data.delivery.readyToken : undefined : data.delivery.acceptanceEligible && data.tracking?.acceptance?.token === data.delivery.acceptanceToken ? data.tracking.acceptance.id : undefined;
    if (data.unavailableReason || currentToken !== job.token) { await this.saveJob({ ...job, status: 'superseded', error: 'Scope, shared requirements, source or approval evidence changed. This earlier milestone cannot be written.' }); return; }
    const frozenIdentity = identityOf(job.binding); const currentIdentity = data.binding && identityOf(data.binding);
    if (!data.binding || data.binding.version !== job.binding.version || (frozenIdentity && currentIdentity && JSON.stringify(frozenIdentity) !== JSON.stringify(currentIdentity))) { await this.saveJob({ ...job, status: 'blocked', error: 'Jira ticket, Spec repository or connection changed. This request cannot be retargeted.' }); return; }
    try {
      if (!this.client.statusWorkflow || !this.client.transitionStatus) throw new JiraWritebackError('blocked', 'The configured Jira client has no status transition tools.');
      const identity = frozenIdentity ?? currentIdentity ?? await this.client.writebackIdentity();
      // Pin the first resolved connection even when read-only preflight fails.
      if (!frozenIdentity) { job.binding = { ...job.binding, ...identity }; await this.saveJob(job); }
      const workflow = await this.client.statusWorkflow(job.binding.issueKey, identity);
      const latest = await this.snapshot(job.specId);
      const tokenOf = (snapshot: typeof latest) => job.milestone === 'progress' ? snapshot.progressToken : job.milestone === 'review' ? snapshot.delivery.ready ? snapshot.delivery.readyToken : undefined : snapshot.delivery.acceptanceEligible && snapshot.tracking?.acceptance?.token === snapshot.delivery.acceptanceToken ? snapshot.tracking.acceptance.id : undefined;
      if (latest.unavailableReason || tokenOf(latest) !== job.token) { await this.saveJob({ ...job, status: 'superseded', error: 'Source or approval evidence changed during Jira preflight. Review the current versions.' }); return; }
      const rank = statusRank(workflow.status, data.tracking?.mapping);
      if (rank === undefined) throw new JiraWritebackError('blocked', 'Current Jira status is unknown. Set the milestone workflow mapping before automatic transitions.');
      if (rank >= MILESTONE_RANK[job.milestone]) { await this.saveJob({ ...job, status: 'succeeded', actualStatus: workflow.status, error: undefined }); return; }
      const transition = selectMilestoneDestination(job.milestone, workflow.transitions, job.destination ? { [job.milestone]: job.destination } : data.tracking?.mapping);
      job.destination = transition.name; job.status = 'running'; job.ownerPid = process.pid; job.attempts++; await this.saveJob(job); this.active.add(job.id);
      try { const actualStatus = await this.client.transitionStatus(job.binding.issueKey, transition.name, workflow.status.name, identity, async () => { const current = await this.snapshot(job.specId); if (current.unavailableReason || tokenOf(current) !== job.token || current.binding?.version !== job.binding.version) throw new JiraWritebackError('blocked', 'Source, scope or approval evidence changed before dispatch. Review the current versions.'); }); job.status = 'succeeded'; job.actualStatus = actualStatus; delete job.error; }
      catch (error) { job.status = error instanceof JiraWritebackError ? error.status : 'uncertain'; job.error = error instanceof JiraWritebackError ? error.message : 'Jira transition result is unknown. Check Jira; replay is disabled.'; }
      finally { delete job.ownerPid; try { await this.saveJob(job); } finally { this.active.delete(job.id); } }
    } catch (error) {
      if (['running', 'succeeded', 'uncertain'].includes(job.status)) throw error;
      await this.saveJob({ ...job, status: error instanceof JiraWritebackError ? error.status : 'retryable', error: error instanceof JiraWritebackError ? error.message : 'Unable to read Jira workflow. Check the connection and retry.' });
    }
  }
}
