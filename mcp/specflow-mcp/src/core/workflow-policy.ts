import type { StageId, SpecFile } from './schemas.js';

export const WORKFLOW_STAGES: Record<SpecFile['workflow']['workflowKind'], readonly StageId[]> = {
  standard: ['spec', 'requirements', 'design', 'develop', 'test', 'build', 'deploy', 'ops'],
  bugfix: ['spec', 'develop', 'test', 'build', 'deploy', 'ops'],
  documentation: ['spec', 'requirements', 'design'],
};

export function isFinalStage(spec: Pick<SpecFile, 'stages'>, stageId: StageId): boolean {
  return spec.stages.filter(stage => !stage.skipped).at(-1)?.id === stageId;
}

export function canAutoApprove(spec: SpecFile, stageId: StageId): boolean {
  return spec.workflow.autoChecks && spec.workflow.risk === 'low' && (stageId === 'test' || stageId === 'build');
}
