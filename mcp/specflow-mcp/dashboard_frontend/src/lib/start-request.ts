import type { StageId } from '../types';
import type { FlowPhase } from '../../../src/workspace/flow-engine';
export interface StartRequest {
  stageId: StageId;
  expectedRevision: number;
  expectedPhase: FlowPhase;
  profileId?: string;
  requestId: string;
}
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Retain the exact Start input when its HTTP acknowledgement is lost. */
export function prepareStart(storage: Storage, key: string, input: Omit<StartRequest, 'requestId'>, createId: () => string): StartRequest {
  const raw = storage.getItem(key);
  if (raw) {
    try {
      const previous: StartRequest = JSON.parse(raw);
      if (typeof previous.requestId === 'string' && previous.stageId === input.stageId && previous.expectedRevision === input.expectedRevision && previous.expectedPhase === input.expectedPhase) return previous;
    } catch { /* A malformed local preference does not authorize an execution. */ }
  }
  const request = { ...input, requestId: createId() };
  storage.setItem(key, JSON.stringify(request));
  return request;
}
