import { createHash } from 'node:crypto';
import { assertEvidence } from '../core/check-runner.js';
import type { PublicWorkflow, SpecMetadata } from './models.js';
import { flowComplete } from './flow-engine.js';
export const digestOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export interface DeliveryRepository { repoId: string; name: string; url?: string; workflow?: PublicWorkflow; publicWorkflow?: PublicWorkflow; source?: string; pendingPublication?: boolean; running?: boolean; unavailableReason?: string }
export interface DeliveryRepositoryState { repoId: string; name: string; ready: boolean; acceptanceEligible: boolean; blockers: string[]; source?: string; buildRunId?: string; buildApprovalId?: string }
export interface DeliveryEvaluation { ready: boolean; acceptanceEligible: boolean; blockers: string[]; repositories: DeliveryRepositoryState[]; readyToken: string; acceptanceToken: string }
export function humanApproval(flow: PublicWorkflow, stageId: string, source?: string) {
  const stage = flow.stages.find(item => item.id === stageId);
  return [...flow.approvals].reverse().find(record => record.actor === 'human' && record.stageId === stageId && record.revision === stage?.revision && record.sharedVersion === flow.sharedVersion && (!source || record.codeFingerprint === source));
}
export function evaluateDelivery(shared: PublicWorkflow, sharedBlocked: boolean, inputs: DeliveryRepository[], kind: SpecMetadata['workflowKind'] = 'standard'): DeliveryEvaluation {
  const blockers: string[] = [];
  if (!inputs.length) blockers.push('Configure at least one coding repository in this Workspace.');
  if (sharedBlocked || !flowComplete(shared) || !shared.sharedVersion) blockers.push('Shared requirements are unapproved, stale or under revision.');
  const repositories = inputs.map(repo => {
    const issues: string[] = []; const flow = repo.workflow; const published = repo.publicWorkflow;
    if (!flow || !published) issues.push('Create and approve this repository’s Dev workflow.');
    else {
      if (flow.sharedVersion !== shared.sharedVersion) issues.push('Dev uses an older shared requirements version.');
      if (repo.pendingPublication) issues.push('Publish the pending approval first.');
      if (repo.running) issues.push('Wait for the running Agent.');
      if (!repo.source) issues.push(repo.unavailableReason ?? 'Map the coding repository and verify its source.');
      for (const id of ['design', 'develop', 'test', 'build'] as const) {
        const stage = flow.stages.find(item => item.id === id); const publicStage = published.stages.find(item => item.id === id);
        if (id === 'design' && kind === 'bugfix' && stage?.skipped && publicStage?.skipped) continue;
        if (!stage || stage.skipped || stage.gate.status !== 'approved' || publicStage?.gate.status !== 'approved' || publicStage.revision !== stage.revision || !humanApproval(published, id, id === 'design' ? undefined : repo.source)) issues.push('Current human ' + id.toUpperCase() + ' approval is required.');
        if (id === 'test' || id === 'build') {
          try { assertEvidence(stage?.evidence, id, repo.source); assertEvidence(publicStage?.evidence, id, repo.source); } catch { issues.push('Successful current-source ' + id.toUpperCase() + ' evidence is required.'); }
        }
        if (id === 'develop') {
          for (const current of [stage, publicStage]) {
            if (!current?.subtasks?.length || current.subtasks.some(task => !task.completed || task.review?.status !== 'approved' || task.review.developRevision !== current.revision || task.review.taskAttempt !== task.attempt || task.review.codeFingerprint !== repo.source)) { issues.push('Approve all current-attempt implementation reports for this source.'); break; }
          }
        }
      }
    }
    const ready = !issues.length;
    const acceptanceEligible = ready && !!flow && !!published && flowComplete(flow) && flowComplete(published) && flow.stages.filter(stage => !stage.skipped).every(stage => published.stages.find(item => item.id === stage.id)?.revision === stage.revision && !!humanApproval(published, stage.id));
    if (ready && !acceptanceEligible) issues.push('Finish and approve all Dev stages before final delivery acceptance.');
    const build = flow?.stages.find(stage => stage.id === 'build');
    return { repoId: repo.repoId, name: repo.name, ready, acceptanceEligible, blockers: [...new Set(issues)], source: repo.source, buildRunId: build?.evidence?.runId, buildApprovalId: published ? humanApproval(published, 'build', repo.source)?.eventId : undefined };
  });
  const scope = inputs.map(repo => [repo.repoId, repo.url]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const readyToken = digestOf([kind, shared.sharedVersion, scope, inputs.map(repo => [repo.repoId, repo.source, repo.workflow?.sharedVersion, repo.workflow?.stages.filter(s => ['design', 'develop', 'test', 'build'].includes(s.id)).map(s => [s.id, s.revision, s.evidence?.runId, repo.publicWorkflow && humanApproval(repo.publicWorkflow, s.id, s.id === 'design' ? undefined : repo.source)?.eventId])])]);
  return { blockers, repositories, ready: !blockers.length && repositories.every(repo => repo.ready), acceptanceEligible: !blockers.length && repositories.every(repo => repo.acceptanceEligible), readyToken, acceptanceToken: digestOf([readyToken, inputs.map(repo => [repo.repoId, repo.workflow?.stages.map(s => [s.id, s.revision, s.gate.status, repo.publicWorkflow && humanApproval(repo.publicWorkflow, s.id)?.eventId])])]) };
}
