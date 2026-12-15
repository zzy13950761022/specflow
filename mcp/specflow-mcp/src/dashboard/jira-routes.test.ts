import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerJiraRoutes } from './jira-routes.js';
import { JiraIntegration } from '../integrations/jira.js';
import { AgentSettingsStore } from '../automation/agent-settings.js';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { stringify } from 'smol-toml';

it('uses only the saved default Agent for Jira discovery, authentication and reads', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'default-agent-jira-'));
  const server = Fastify();
  const settings = new AgentSettingsStore(root);
  const configPath = join(root, 'config.toml');
  const connection = { command: process.execPath, args: [fileURLToPath(new URL('../integrations/fixtures/jira-server.mjs', import.meta.url))], env: { JIRA_AUDIT: join(root, 'calls'), JIRA_AUTH_FILE: join(root, 'session'), JIRA_BASE_URL: 'https://jira.example.test' } };
  vi.stubEnv('SPECFLOW_JIRA_MCP_SERVER', 'example-jira');
  vi.stubEnv('SPECFLOW_JIRA_AUTH_TOOL', 'verify_session');
  await fs.writeFile(configPath, stringify({ mcp_servers: { 'example-jira': connection } }));
  await settings.save({ revision: 0, defaultProfileId: 'default', profiles: [{ id: 'default', name: 'Default', agent: 'codex', configPath }, { id: 'other', name: 'Other', agent: 'claude', configPath: '/missing-other-config' }] });
  registerJiraRoutes(server, new JiraIntegration(settings, 1500, 1500));
  try {
    const status = (await server.inject({ url: '/api/integrations/jira' })).json();
    expect(status).toEqual({ configured: true, authenticationAvailable: true, profileId: 'default' });
    expect(await fs.stat(join(root, 'calls')).catch(() => null)).toBeNull();
    const stale = await server.inject({ method: 'POST', url: '/api/integrations/jira/issue', payload: { ticketId: 'TEAM-1', profileId: 'other' } });
    expect(stale.statusCode).toBe(502);
    expect(stale.json().error).toContain('Default Agent changed');
    const auth = await server.inject({ method: 'POST', url: '/api/integrations/jira/authenticate', payload: { profileId: 'default' } });
    expect(auth.json()).toEqual({ authenticated: true });
    const read = await server.inject({ method: 'POST', url: '/api/integrations/jira/issue', payload: { ticketId: 'AUTHRETRY-1', profileId: 'default' } });
    expect(read.json()).toEqual({ key: 'AUTHRETRY-1', summary: 'Shipping validation', description: 'Given an order\nThen calculate shipping' });
    const calls = (await fs.readFile(join(root, 'calls'), 'utf8')).trim().split('\n');
    expect(calls).toEqual(['verify_session', 'get_issue']);
  } finally { await server.close(); await fs.rm(root, { recursive: true, force: true }); vi.unstubAllEnvs(); }
});

it('reports no default Agent and blocks Jira when either MCP is missing', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'missing-default-jira-'));
  const settings = new AgentSettingsStore(root);
  const jira = new JiraIntegration(settings);
  try {
    expect(await jira.status()).toMatchObject({ configured: false, message: expect.stringContaining('Set a default Agent') });
    vi.stubEnv('SPECFLOW_JIRA_MCP_SERVER', 'example-jira');
    const configPath = join(root, 'claude.json');
    await fs.writeFile(configPath, JSON.stringify({ mcpServers: { 'other-jira': { command: process.execPath, args: [], env: {} } } }));
    await settings.save({ revision: 0, defaultProfileId: 'default', profiles: [{ id: 'default', name: 'Default', agent: 'claude', configPath }] });
    expect(await jira.status()).toMatchObject({ configured: false, profileId: 'default', message: expect.stringContaining('example-jira') });
    await expect(jira.issue('TEST-1')).rejects.toThrow('example-jira');
    await expect(jira.authenticate()).rejects.toThrow('example-jira');
  } finally { await fs.rm(root, { recursive: true, force: true }); vi.unstubAllEnvs(); }
});

it('Jira routes work without a session while rejecting command injection', async () => {
  const server = Fastify(); const jira = new JiraIntegration('/missing');
  const issue = vi.spyOn(jira, 'issue').mockResolvedValue({ key: 'TEST-1', summary: 'Summary', description: 'Requirements' });
  const authenticate = vi.spyOn(jira, 'authenticate').mockResolvedValue({ authenticated: true });
  registerJiraRoutes(server, jira);
  try {
    expect((await server.inject({ method: 'POST', url: '/api/integrations/jira/issue', payload: { ticketId: 'TEST-1', command: 'arbitrary' } })).statusCode).toBe(400);
    expect(issue).not.toHaveBeenCalled();
    expect((await server.inject({ method: 'POST', url: '/api/integrations/jira/authenticate', payload: { entry_url: 'https://untrusted.example', store_path: '/tmp/arbitrary' } })).statusCode).toBe(400);
    expect(authenticate).not.toHaveBeenCalled();
    expect((await server.inject({ method: 'POST', url: '/api/integrations/jira/authenticate', payload: {} })).json()).toEqual({ authenticated: true });
    expect(authenticate).toHaveBeenCalledTimes(1);
    const response = await server.inject({ method: 'POST', url: '/api/integrations/jira/issue', payload: { ticketId: 'test-1' } });
    expect(response.json()).toEqual({ key: 'TEST-1', summary: 'Summary', description: 'Requirements' });
    expect(issue).toHaveBeenCalledWith('TEST-1');
  } finally { await server.close(); }
});
