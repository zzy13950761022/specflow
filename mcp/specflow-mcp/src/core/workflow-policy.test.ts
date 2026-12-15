import { it, expect } from 'vitest';
import { StageMachine } from './stage-machine.js';
import { canAutoApprove } from './workflow-policy.js';
import { nextActions, synchronizeExecution } from './execution.js';

it('bugfix advances from SPEC to DEVELOP with explicit skip reasons', () => {
  const machine = new StageMachine();
  let spec = machine.createSpec({ ticketId: 'BUG-1', title: 'Fix', workflowKind: 'bugfix' });
  spec = machine.recordAiOutput(spec, 'spec', { kind: 'markdown', path: 'spec.md' });
  spec = machine.advance(machine.approve(spec, 'spec'), 'spec');
  expect(spec.currentStageId).toBe('develop');
  expect(spec.stages[1].skipped).toBe(true);
  expect(spec.stages[1].skipReason).toContain('bugfix');
  expect(spec.stages[1].gate.status).not.toBe('approved');
});
it('documentation runs SPEC, REQUIREMENTS and DESIGN and completes on final human approval', () => {
  const machine = new StageMachine();
  let spec = machine.createSpec({ ticketId: 'DOC-1', title: 'Docs', workflowKind: 'documentation' });
  expect(spec.stages.filter((stage) => !stage.skipped).map((stage) => stage.id)).toEqual(['spec', 'requirements', 'design']);
  for (const id of ['spec', 'requirements', 'design'] as const) {
    expect(spec.currentStageId).toBe(id);
    spec = machine.recordAiOutput(spec, id, { kind: 'markdown', path: id + '.md' });
    expect(synchronizeExecution(spec).execution.status).toBe('waiting_review');
    spec = machine.approve(spec, id);
    if (id !== 'design') spec = machine.advance(spec, id);
  }
  expect(synchronizeExecution(spec).execution.status).toBe('completed');
  expect(nextActions(spec)).toEqual([]);
  expect(() => machine.advance(spec, 'design')).toThrow(/final stage/);
  expect(() => machine.recordAiOutput(spec, 'develop', { kind: 'markdown', path: 'develop.md' })).toThrow();
  spec = machine.reopen(spec, 'design', 'Clarify interfaces');
  expect(synchronizeExecution(spec).execution.status).not.toBe('completed');
  expect(spec.currentStageId).toBe('design');
  expect(spec.stages.slice(3).every(stage => stage.skipped)).toBe(true);
});
it('automatic checks require explicit low-risk opt-in and never approve release decisions', () => {
  const spec = new StageMachine().createSpec({ ticketId: 'AUTO-1', title: 'Policy', risk: 'low', autoChecks: true });
  expect(canAutoApprove(spec, 'test')).toBe(true);
  expect(canAutoApprove(spec, 'deploy')).toBe(false);
  spec.workflow.risk = 'high';
  expect(canAutoApprove(spec, 'test')).toBe(false);
});
