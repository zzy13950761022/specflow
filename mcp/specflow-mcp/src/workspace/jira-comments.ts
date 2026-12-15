import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { JiraTicketId, JiraWritebackError, type JiraWritebackIdentity, type JiraWriteFailure } from '../integrations/jira.js';
import type { StageId } from '../core/schemas.js';
import type { SpecCenterService } from './centers.js';
import type { ApprovalIntent, FlowTarget } from './models.js';
import type { WorkspaceStore } from './store.js';
import { safeRelative } from './paths.js';
import { readJson, writeJson } from './io.js';
import { repositoryWebUrl } from './repository-url.js';

export interface JiraCommentsBinding extends Partial<JiraWritebackIdentity> {
  enabled: boolean; version: string; issueKey: string; documentBaseUrl: string; enabledAt: string;
}
export interface JiraCommentPlan {
  binding: JiraCommentsBinding; stageId: StageId; revision: number;
  phase: 'artifact' | 'plan' | 'reports'; paths: string[];
}
export interface JiraCommentJob {
  id: string; target: FlowTarget; approvalEventId: string; commit: string; plan: JiraCommentPlan;
  comment: string; status: 'pending' | 'running' | 'succeeded' | JiraWriteFailure;
  attempts: number; createdAt: string; updatedAt: string; ownerPid?: number; commentId?: string; error?: string;
}
export interface JiraCommentsState { binding: JiraCommentsBinding | null; jobs: JiraCommentJob[]; unavailableReason?: string; error?: string }
export interface JiraCommentsClient {
  writebackIdentity(): Promise<JiraWritebackIdentity>;
  issue(key: string, profileId?: string): Promise<{ key: string }>;
  addApprovalComment(key: string, comment: string, expected: JiraWritebackIdentity): Promise<{ commentId?: string }>;
}
const identityOf = (binding: JiraCommentsBinding): JiraWritebackIdentity | undefined => binding.profileId && binding.instanceId && binding.connectionId ? { profileId: binding.profileId, instanceId: binding.instanceId, connectionId: binding.connectionId } : undefined;

/** Local host outbox. Public workflows and Agent context never contain bindings or jobs. */
export class WorkspaceJiraComments {
  private pending?: Promise<void>;
  private wakeRequested = false;
  private stopped = false;
  private timer?: ReturnType<typeof setInterval>;
  private active = new Set<string>();
  constructor(private readonly centers: SpecCenterService, private readonly client: JiraCommentsClient, private readonly changed: (target: FlowTarget) => void = () => {}) {}
  private async destination(target: FlowTarget): Promise<{ binding: JiraCommentsBinding | null; unavailableReason?: string }> {
    const { metadata, remoteId } = await this.centers.findSpec(target.specId);
    if (remoteId === 'local') return { binding: null, unavailableReason: 'A remote Spec Workspace is required for shareable document links.' };
    const issue = JiraTicketId.safeParse(metadata.ticketId);
    if (!issue.success) return { binding: null, unavailableReason: 'This Spec does not have a valid Jira ticket ID.' };
    const documentBaseUrl = repositoryWebUrl((await this.centers.getCenter(remoteId)).url);
    if (!documentBaseUrl) return { binding: null, unavailableReason: 'The Spec Workspace remote does not provide a supported GitHub document URL.' };
    // Local configuration discovery only; unavailable Jira must not prevent approval.
    let identity: JiraWritebackIdentity | undefined;
    try { identity = await this.client.writebackIdentity(); } catch { /* Dispatch records the failure after approval. */ }
    const version = createHash('sha256').update(JSON.stringify([issue.data, documentBaseUrl])).digest('hex');
    return { binding: { ...identity, enabled: true, version, issueKey: issue.data, documentBaseUrl, enabledAt: metadata.createdAt } };
  }
  private jobPath(store: WorkspaceStore, target: FlowTarget, id: string) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid Jira comment job ID');
    return store.localPath(target, 'jira-comments/jobs/' + id + '.json');
  }
  async state(target: FlowTarget): Promise<JiraCommentsState> {
    const { store } = await this.centers.findSpec(target.specId); await store.readFlow(target);
    const destination = await this.destination(target);
    const directory = store.localPath(target, 'jira-comments/jobs');
    const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error; });
    const jobs: JiraCommentJob[] = [];
    for (const file of files.filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
      const job = await readJson<JiraCommentJob | null>(join(directory, file), null); if (job) jobs.push(job);
    }
    const errorsDirectory = store.localPath(target, 'jira-comments/enqueue-errors');
    const errorFiles = await readdir(errorsDirectory).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error; });
    const errors = [];
    for (const file of errorFiles.filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
      const error = await readJson<{ error: string } | null>(join(errorsDirectory, file), null); if (error) errors.push(error);
    }
    return { ...destination, jobs: jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt)), ...(errors.length ? { error: 'Jira comments need queue recovery for ' + errors.length + ' approval(s).' } : {}) };
  }
  async prepare(target: FlowTarget, input: Omit<JiraCommentPlan, 'binding'> & { expectedBindingVersion?: string }): Promise<JiraCommentPlan | undefined> {
    const { binding } = await this.state(target);
    if (input.expectedBindingVersion && input.expectedBindingVersion !== binding?.version) {
      throw new Error('Jira comments settings changed. Reload the approval preview before approving.');
    }
    if (!binding?.enabled) return undefined;
    const paths = [...new Set(input.paths.map(path => safeRelative(path)))];
    if (!paths.length || paths.some(path => !/^(artifacts|reviews)\/.+\.(md|json)$/.test(path))) throw new Error('Jira comments require reviewed document paths.');
    return { binding: structuredClone(binding), stageId: input.stageId, revision: input.revision, phase: input.phase, paths };
  }
  async enqueue(intent: ApprovalIntent): Promise<void> {
    if (intent.status !== 'complete' || !intent.jiraCommentPlan || !intent.commit) return;
    const commit = intent.commit;
    const { store, remoteId } = await this.centers.findSpec(intent.target.specId);
    if (remoteId === 'local') return;
    const plan = intent.jiraCommentPlan;
    const id = createHash('sha256').update(JSON.stringify([plan.binding.instanceId, plan.binding.issueKey, intent.target, intent.eventId])).digest('hex');
    const path = this.jobPath(store, intent.target, id);
    const created = await this.centers.config.locks.withLock('flow', path, 'enqueue-jira-comment', async () => {
      if (await readJson(path, null)) return false;
      const prefix = store.flowRelativePath(intent.target) + '/';
      const links = plan.paths.map(name => {
        const relative = safeRelative(name);
        if (!intent.files[prefix + relative]) throw new Error('Reviewed Jira document is missing from the published approval snapshot.');
        return plan.binding.documentBaseUrl + '/blob/' + intent.commit + '/' + (prefix + relative).split('/').map(encodeURIComponent).join('/');
      });
      const comment = [
        '[Specflow] ' + plan.stageId.toUpperCase() + ' r' + plan.revision + ' approved (' + plan.phase + ')',
        'Scope: ' + intent.target.scope + (intent.target.scope === 'dev' ? ' / ' + intent.target.repoId : ''),
        'Approved at: ' + intent.createdAt,
        ...links.map(link => 'Reviewed document: ' + link),
        'Approval event: ' + intent.eventId,
        'Sync reference: specflow:' + id,
      ].join('\n');
      if (comment.length > 30000) throw new Error('Jira approval comment exceeds 30,000 characters.');
      const now = new Date().toISOString();
      await writeJson(path, { id, target: intent.target, approvalEventId: intent.eventId, commit, plan, comment, status: 'pending', attempts: 0, createdAt: now, updatedAt: now } satisfies JiraCommentJob);
      return true;
    });
    if (created) { this.changed(intent.target); this.wake(); }
  }
  async afterPublication(intent: ApprovalIntent): Promise<void> {
    if (!intent.jiraCommentPlan || intent.status !== 'complete') return;
    const { store } = await this.centers.findSpec(intent.target.specId);
    const eventKey = createHash('sha256').update(intent.eventId).digest('hex');
    const errorPath = store.localPath(intent.target, 'jira-comments/enqueue-errors/' + eventKey + '.json');
    try {
      await this.enqueue(intent);
      if (await readJson(errorPath, null)) await writeJson(errorPath, null);
    } catch {
      // A completed approval remains successful even if the local outbox is unavailable.
      await writeJson(errorPath, { error: 'Approval is published; Jira comment queue needs recovery. Restart or retry Jira synchronization.' }).catch(() => {});
      this.changed(intent.target);
    }
  }
  private async targets() {
    const result: FlowTarget[] = [];
    for (const remoteId of ['local', ...(await this.centers.config.read()).centers.map(center => center.remoteId)]) {
      const store = await this.centers.getStore(remoteId); result.push(...await store.listFlows());
    }
    return result;
  }
  async recover(): Promise<void> {
    for (const target of await this.targets()) {
      const { store } = await this.centers.findSpec(target.specId);
      for (const job of (await this.state(target)).jobs) {
        if (job.status !== 'running' || this.active.has(job.id)) continue;
        let alive = false;
        if (job.ownerPid && job.ownerPid !== process.pid) try { process.kill(job.ownerPid, 0); alive = true; } catch (error) { alive = (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
        if (!alive) await writeJson(this.jobPath(store, target, job.id), { ...job, status: 'uncertain', ownerPid: undefined, updatedAt: new Date().toISOString(), error: 'Previous comment request was interrupted. Check Jira; replay is disabled.' });
      }
      for (const intent of await store.listIntents(target)) await this.afterPublication(intent);
    }
    this.wake();
  }
  async retry(target: FlowTarget, id: string): Promise<JiraCommentsState> {
    const { store } = await this.centers.findSpec(target.specId);
    const path = this.jobPath(store, target, id);
    await this.centers.config.locks.withLock('flow', path, 'retry-jira-comment', async () => {
      const job = await readJson<JiraCommentJob | null>(path, null);
      if (!job || !['auth_required', 'retryable', 'blocked'].includes(job.status)) throw new Error('Cannot retry this Jira comment. Uncertain and successful writes are never replayed.');
      await writeJson(path, { ...job, status: 'pending', error: undefined, updatedAt: new Date().toISOString() });
    });
    this.wake(); return this.state(target);
  }
  private wake() {
    if (this.stopped) return;
    this.wakeRequested = true;
    if (this.pending) return;
    this.pending = (async () => { do { this.wakeRequested = false; await this.drain(); } while (this.wakeRequested && !this.stopped); })()
      .catch(() => { /* Durable jobs remain available for explicit retry/recovery. */ })
      .finally(() => { this.pending = undefined; if (this.wakeRequested && !this.stopped) this.wake(); });
  }
  start() { this.stopped = false; if (!this.timer) { this.timer = setInterval(() => { if (!this.stopped) void this.recover().catch(() => {}); }, 5000); this.timer.unref(); } this.wake(); }
  async stop() { this.stopped = true; clearInterval(this.timer); this.timer = undefined; await this.whenIdle(); }
  async whenIdle() { while (this.pending) await this.pending; }
  private async drain() {
    for (const target of await this.targets()) {
      if (this.stopped) break;
      for (const job of (await this.state(target)).jobs.filter(item => item.status === 'pending').reverse()) {
        if (this.stopped) break;
        const key = createHash('sha256').update(job.plan.binding.issueKey).digest('hex');
        try {
          await this.centers.config.locks.withLock('flow', join(this.centers.config.home, 'jira-comments', key), 'write-jira-comment', () => this.execute(job));
        } catch { /* Another local host owns this issue; retry pending work on the next wake. */ }
      }
    }
  }
  private async execute(candidate: JiraCommentJob) {
    const { store } = await this.centers.findSpec(candidate.target.specId);
    const path = this.jobPath(store, candidate.target, candidate.id);
    const job = await readJson<JiraCommentJob | null>(path, null); if (!job || job.status !== 'pending') return;
    const { binding } = await this.destination(job.target);
    const frozenIdentity = identityOf(job.plan.binding);
    if (!binding || binding.issueKey !== job.plan.binding.issueKey || binding.documentBaseUrl !== job.plan.binding.documentBaseUrl || (frozenIdentity && identityOf(binding) && JSON.stringify(frozenIdentity) !== JSON.stringify(identityOf(binding)))) {
      await writeJson(path, { ...job, status: 'blocked', error: 'Jira comment destination changed. This frozen request cannot use a different ticket, repository or Jira connection.', updatedAt: new Date().toISOString() }); this.changed(job.target); return;
    }
    let identity = frozenIdentity ?? identityOf(binding);
    if (!identity) {
      try { identity = await this.client.writebackIdentity(); }
      catch (error) {
        await writeJson(path, { ...job, status: error instanceof JiraWritebackError ? error.status : 'retryable', error: error instanceof JiraWritebackError ? error.message : 'Unable to discover Jira MCP. Check the default Agent configuration and retry.', updatedAt: new Date().toISOString() }); this.changed(job.target); return;
      }
    }
    // Persist the first resolved connection before dispatch; retries cannot retarget it.
    if (!frozenIdentity) job.plan.binding = { ...job.plan.binding, ...identity };
    job.status = 'running'; job.ownerPid = process.pid; job.attempts++; job.updatedAt = new Date().toISOString();
    await writeJson(path, job); this.active.add(job.id); this.changed(job.target);
    try {
      const result = await this.client.addApprovalComment(job.plan.binding.issueKey, job.comment, identity);
      job.status = 'succeeded'; job.commentId = result.commentId; delete job.error;
    } catch (error) {
      job.status = error instanceof JiraWritebackError ? error.status : 'uncertain';
      job.error = error instanceof JiraWritebackError ? error.message : 'Jira comment result is unknown. Check Jira; replay is disabled.';
    } finally {
      delete job.ownerPid; job.updatedAt = new Date().toISOString();
      try { await writeJson(path, job); } finally { this.active.delete(job.id); this.changed(job.target); }
    }
  }
}
