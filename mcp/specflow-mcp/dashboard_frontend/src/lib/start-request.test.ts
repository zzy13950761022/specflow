import { expect, it } from 'vitest';
import { prepareStart, type StartRequest } from './start-request';

it('reuses the exact profile and request identity after a lost Start acknowledgement', () => {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const input: Omit<StartRequest, 'requestId'> = { stageId: 'develop', expectedRevision: 0, expectedPhase: 'plan', profileId: 'original' };
  const first = prepareStart(storage, 'flow', input, () => 'first');
  expect(prepareStart(storage, 'flow', { ...input, profileId: 'changed-default' }, () => 'second')).toEqual(first);
  expect(prepareStart(storage, 'flow', { ...input, expectedPhase: 'implementation' }, () => 'third').requestId).toBe('third');
  storage.removeItem('flow');
  expect(prepareStart(storage, 'flow', input, () => 'fourth').requestId).toBe('fourth');
});
