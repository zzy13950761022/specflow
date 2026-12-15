import { afterEach, expect, it, vi } from 'vitest';
import { workspaceApi, WorkspaceRequestError } from './workspace-api';

afterEach(() => { vi.unstubAllGlobals(); });

it('preserves Jira conflict metadata for the existing Spec link', async () => {
  const existingSpecs = [{ specId: 'TASK-73558--existing', remoteId: 'local', title: 'Existing scope' }];
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Already exists', code: 'JIRA_SPEC_ALREADY_EXISTS', existingSpecs }), { status: 409 })));
  await expect(workspaceApi.create({ ticketId: 'TASK-73558', title: 'Duplicate' })).rejects.toMatchObject({
    status: 409, code: 'JIRA_SPEC_ALREADY_EXISTS', existingSpecs,
  });
});

it('keeps template publication errors intact', async () => {
  const publication = { status: 'failed', message: 'Publication failed' };
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Failed', requestId: 'request', publication }), { status: 409 })));
  try { await workspaceApi.list(); throw new Error('Expected error'); }
  catch (error) { expect(error).toBeInstanceOf(WorkspaceRequestError); expect(error).toMatchObject({ status: 409, requestId: 'request', publication }); }
});

it('encodes Jira uniqueness lookup and passes its abort signal', async () => {
  const controller = new AbortController();
  const fetch = vi.fn(async () => new Response(JSON.stringify({ ticketId: 'TASK-73558', existingSpecs: [] })));
  vi.stubGlobal('fetch', fetch);
  expect(await workspaceApi.jiraSpecs(' task-73558 ', controller.signal)).toEqual({ ticketId: 'TASK-73558', existingSpecs: [] });
  expect(fetch).toHaveBeenCalledWith('/api/workspace/jira-specs?ticketId=%20task-73558%20', expect.objectContaining({ method: 'GET', signal: controller.signal }));
});
