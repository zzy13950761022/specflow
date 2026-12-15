import type { StageId } from '../core/schemas.js';
export interface StagePolicy { discover: boolean; inherit: boolean; includeExcerpts: boolean }
export function policy(stageId: StageId): StagePolicy {
  return { discover: ['spec', 'requirements', 'design'].includes(stageId), inherit: stageId !== 'spec', includeExcerpts: stageId !== 'build' };
}
