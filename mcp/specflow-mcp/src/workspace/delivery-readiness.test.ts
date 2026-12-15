import { expect, it } from 'vitest';
import { evaluateDelivery, type DeliveryRepository } from './delivery-readiness.js';
import { createWorkflow } from './models.js';
const shared = createWorkflow({ specId: 'TEST-1', scope: 'shared' });
shared.sharedVersion = 'shared-1'; shared.stages.forEach(stage => { stage.gate = { status: 'approved' }; });
function repo(repoId = 'code'): DeliveryRepository {
  const flow = createWorkflow({ specId: 'TEST-1', scope: 'dev', repoId }, 'shared-1');
  flow.stages.forEach(stage => {
    stage.gate = { status: 'approved' };
    flow.approvals.push({ stageId: stage.id, eventId: stage.id, revision: 0, actor: 'human', at: 'now', sharedVersion: 'shared-1', codeFingerprint: 'source' });
    if (stage.id === 'test' || stage.id === 'build') stage.evidence = { runId: stage.id, stageId: stage.id, command: 'node', args: [], exitCode: 0, startedAt: 'now', finishedAt: 'now', codeFingerprint: 'source', codeChanged: false, timedOut: false, outputTruncated: false, outputPath: '', coverage: 1 };
    if (stage.id === 'develop') stage.subtasks = [{ id: 'task', description: 'Implement', dependencies: [], completed: true, status: 'done', attempt: 1, review: { id: 'report', status: 'approved', developRevision: 0, taskAttempt: 1, codeFingerprint: 'source', reportPath: 'reviews/task.md', submittedAt: 'now' } }];
  });
  return { repoId, name: repoId, workflow: flow, publicWorkflow: structuredClone(flow), source: 'source', pendingPublication: false, running: false };
}
it('includes every configured repository and rejects an empty scope rather than vacuous readiness', () => {
  expect(evaluateDelivery(shared, false, []).ready).toBe(false);
  const state = evaluateDelivery(shared, false, [repo(), { repoId: 'missing', name: 'Missing' }]);
  expect(state.ready).toBe(false); expect(state.repositories[1].blockers.join(' ')).toMatch(/Dev/i);
});
it('requires current successful checks and report attempts in all repositories', () => {
  expect(evaluateDelivery(shared, false, [repo(), repo('second')]).ready).toBe(true);
  const current = repo(); current.workflow!.stages[1].subtasks![0].review!.taskAttempt = 0;
  expect(evaluateDelivery(shared, false, [current]).ready).toBe(false);
  const failed = repo(); failed.workflow!.stages.find(s => s.id === 'test')!.evidence!.coverage = 0.5;
  expect(evaluateDelivery(shared, false, [failed]).ready).toBe(false);
});
it('fences source changes, stale shared revisions, pending publications and unapproved drafts', () => {
  for (const change of [
    (r: DeliveryRepository) => { r.source = 'changed'; },
    (r: DeliveryRepository) => { r.workflow!.sharedVersion = 'old'; },
    (r: DeliveryRepository) => { r.pendingPublication = true; },
    (r: DeliveryRepository) => { r.workflow!.stages[0].gate = { status: 'not_ready' }; },
    (r: DeliveryRepository) => { r.publicWorkflow!.stages[3].gate = { status: 'not_ready' }; },
  ]) { const current = repo(); change(current); expect(evaluateDelivery(shared, false, [current]).ready).toBe(false); }
  expect(evaluateDelivery(shared, true, [repo()]).ready).toBe(false);
});
it('separates readiness from final acceptance eligibility without using OPS as proof of delivery', () => {
  const current = repo(); current.workflow!.stages.find(s => s.id === 'ops')!.gate = { status: 'pending_review' };
  expect(evaluateDelivery(shared, false, [current])).toMatchObject({ ready: true, acceptanceEligible: false });
  expect(evaluateDelivery(shared, false, [repo()])).toMatchObject({ ready: true, acceptanceEligible: true });
});
it('preserves bugfix skipped DESIGN without requiring an invented approval', () => {
  const current = repo(); current.workflow!.stages[0].skipped = true; current.publicWorkflow!.stages[0].skipped = true;
  current.publicWorkflow!.approvals = current.publicWorkflow!.approvals.filter(record => record.stageId !== 'design');
  expect(evaluateDelivery(shared, false, [current], 'bugfix').ready).toBe(true);
  expect(evaluateDelivery(shared, false, [current], 'standard').ready).toBe(false);
});
