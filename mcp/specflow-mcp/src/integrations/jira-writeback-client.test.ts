import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentSettingsStore } from '../automation/agent-settings.js';
import { JiraIntegration } from './jira.js';

let home: string; let jira: JiraIntegration; let settings: AgentSettingsStore; let configPath: string;
beforeEach(async () => {
  vi.stubEnv('SPECFLOW_JIRA_MCP_SERVER', 'example-jira');
  vi.stubEnv('SPECFLOW_JIRA_BASE_URL', 'https://jira.example.test');
  home = await mkdtemp(join(tmpdir(), 'jira-writeback-client-'));
  configPath = join(home, 'codex.toml');
  const connection = { command: process.execPath, args: [fileURLToPath(new URL('./fixtures/jira-writeback-server.mjs', import.meta.url))], env: { JIRA_BASE_URL: 'https://jira.example.test', JIRA_AUDIT: join(home, 'calls') } };
  const { stringify } = await import('smol-toml');
  await writeFile(configPath, stringify({ mcp_servers: { 'example-jira': connection } }));
  settings = new AgentSettingsStore(home);
  await settings.save({ revision: 0, defaultProfileId: 'local', profiles: [{ id: 'local', name: 'Local', agent: 'codex', command: process.execPath, configPath }] });
  jira = new JiraIntegration(settings, 1500);
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); vi.unstubAllEnvs(); });

it('discovers write capability without mutation and writes only to the pinned connection', async () => {
  const identity = await jira.writebackIdentity();
  expect(identity).toMatchObject({ profileId: 'local', instanceId: 'https://jira.example.test' });
  expect(await readFile(join(home, 'calls'), 'utf8').catch(() => '')).toBe('');
  expect(await jira.addApprovalComment('TEST-1', 'Approved document: https://git.example/spec', identity)).toEqual({ commentId: '10001' });
  expect(JSON.parse((await readFile(join(home, 'calls'), 'utf8')).trim())).toEqual({ issue_key: 'TEST-1', comment: 'Approved document: https://git.example/spec' });
});
it('dispatches writes to the explicit Jira URL even when the Agent MCP has another default', async () => {
  const { stringify } = await import('smol-toml');
  const targetAudit = join(home, 'targets');
  const server = (baseUrl: string) => ({
    command: process.execPath,
    args: [fileURLToPath(new URL('./fixtures/jira-writeback-server.mjs', import.meta.url))],
    env: { JIRA_BASE_URL: baseUrl, JIRA_AUDIT: join(home, 'calls'), JIRA_TARGET_AUDIT: targetAudit },
  });
  vi.stubEnv('SPECFLOW_JIRA_BASE_URL', 'https://explicit-jira.example.test/instance');
  await writeFile(configPath, stringify({ mcp_servers: { 'example-jira': server('https://explicit-jira.example.test/instance') } }));
  const identity = await jira.writebackIdentity();
  expect(identity.instanceId).toBe('https://explicit-jira.example.test/instance');
  await writeFile(configPath, stringify({ mcp_servers: { 'example-jira': server('https://changed-agent-jira.example.test/other') } }));
  await jira.addApprovalComment('TEST-1', 'Approved', identity);
  expect((await readFile(targetAudit, 'utf8')).trim()).toBe('https://explicit-jira.example.test/instance');
});
it('blocks writes after the default profile changes', async () => {
  const identity = await jira.writebackIdentity();
  await settings.save({ ...await settings.load(), defaultProfileId: undefined });
  await expect(jira.addApprovalComment('TEST-1', 'Approved', identity)).rejects.toMatchObject({ status: 'blocked' });
  expect(await readFile(join(home, 'calls'), 'utf8').catch(() => '')).toBe('');
});
it('sanitizes permission and authentication errors', async () => {
  const identity = await jira.writebackIdentity();
  await expect(jira.addApprovalComment('AUTH-1', 'Approved', identity)).rejects.toMatchObject({ status: 'auth_required' });
  try { await jira.addApprovalComment('DENIED-1', 'Approved', identity); throw new Error('Expected denial'); }
  catch (error) { expect(error).toMatchObject({ status: 'blocked' }); expect(String(error)).not.toContain('private-token'); }
});
it('treats a sent request timeout and an unrecognized response as uncertain', async () => {
  const identity = await jira.writebackIdentity();
  await expect(jira.addApprovalComment('WAIT-1', 'Approved', identity)).rejects.toMatchObject({ status: 'uncertain' });
  await expect(jira.addApprovalComment('UNKNOWN-1', 'Approved', identity)).rejects.toMatchObject({ status: 'uncertain' });
});
it('does not treat issue key numbers in an ambiguous error as HTTP status evidence', async () => {
  const identity = await jira.writebackIdentity();
  for (const key of ['AMBIGUOUS-401', 'AMBIGUOUS-403', 'AMBIGUOUS-429']) {
    await expect(jira.addApprovalComment(key, 'Approved', identity)).rejects.toMatchObject({ status: 'uncertain' });
  }
});
it('pins the Jira context path as part of the effective connection identity', async () => {
  const identity = await jira.writebackIdentity();
  const configPath = (await settings.load()).profiles[0].configPath!;
  vi.stubEnv('SPECFLOW_JIRA_BASE_URL', undefined);
  await writeFile(configPath, (await readFile(configPath, 'utf8')).replaceAll('jira.example.test', 'jira.example.test/jira'));
  expect(await jira.writebackIdentity()).not.toEqual(identity);
  await expect(jira.addApprovalComment('TEST-1', 'Approved', identity)).rejects.toMatchObject({ status: 'blocked' });
  expect(await readFile(join(home, 'calls'), 'utf8').catch(() => '')).toBe('');
});
it('reads native destinations, transitions by discovered ID and verifies exact status readback', async () => {
  const identity = await jira.writebackIdentity();
  expect((await jira.statusWorkflow('TEST-1', identity)).status.name).toBe('Open');
  await expect(jira.transitionStatus('TEST-1', 'In Progress', 'Open', identity)).resolves.toMatchObject({ name: 'In Progress' });
  const calls = (await readFile(join(home, 'calls'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(calls).toEqual([{ issue_key: 'TEST-1', transition_id: '141' }]);
});
it('blocks stale preflight and required fields without dispatching and sanitizes status errors', async () => {
  const identity = await jira.writebackIdentity();
  await expect(jira.transitionStatus('TEST-1', 'In Progress', 'In Review', identity)).rejects.toMatchObject({ status: 'retryable' });
  await expect(jira.transitionStatus('REQUIRES-1', 'Resolved', 'Open', identity)).rejects.toMatchObject({ status: 'blocked' });
  await expect(jira.statusWorkflow('AUTHSTATUS-1', identity)).rejects.toMatchObject({ status: 'auth_required' });
  expect(await readFile(join(home, 'calls'), 'utf8').catch(() => '')).toBe('');
});
it('requires destination readback and never treats unknown sent status results as retryable', async () => {
  const identity = await jira.writebackIdentity();
  await expect(jira.transitionStatus('UNKNOWNSTATUS-1', 'In Progress', 'Open', identity)).rejects.toMatchObject({ status: 'uncertain' });
  await expect(jira.transitionStatus('DENIEDSTATUS-1', 'In Progress', 'Open', identity)).rejects.toMatchObject({ status: 'blocked' });
  await settings.save({ ...await settings.load(), defaultProfileId: undefined });
  await expect(jira.transitionStatus('TEST-1', 'In Progress', 'Open', identity)).rejects.toMatchObject({ status: 'blocked' });
});
it('does not replay a sent transition when readback requires authentication', async () => {
  const identity = await jira.writebackIdentity();
  await expect(jira.transitionStatus('READBACKAUTH-1', 'In Progress', 'Open', identity)).rejects.toMatchObject({ status: 'uncertain' });
});
it('revalidates evidence immediately before the native transition call', async () => {
  const identity = await jira.writebackIdentity();
  await expect(jira.transitionStatus('TEST-1', 'In Progress', 'Open', identity, async () => { throw new Error('Evidence changed'); })).rejects.toMatchObject({ status: 'retryable' });
  expect(await readFile(join(home, 'calls'), 'utf8').catch(() => '')).toBe('');
});
it('reads the exact current issue status without performing a transition or comment', async () => {
  const identity = await jira.writebackIdentity();
  await expect(jira.issueStatus('TEST-1', identity)).resolves.toEqual({ name: 'Open' });
  await expect(jira.issueStatus('AUTHSTATUS-1', identity)).rejects.toMatchObject({ status: 'auth_required' });
  expect(await readFile(join(home, 'calls'), 'utf8').catch(() => '')).toBe('');
  await settings.save({ ...await settings.load(), defaultProfileId: undefined });
  await expect(jira.issueStatus('TEST-1', identity)).rejects.toMatchObject({ status: 'blocked' });
});
