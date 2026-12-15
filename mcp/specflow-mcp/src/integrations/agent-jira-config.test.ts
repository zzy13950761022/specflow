import { afterEach, beforeEach, expect, it } from 'vitest';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { stringify } from 'smol-toml';
import { discoverAgentJira } from './agent-jira-config.js';
import type { AgentProfile } from '../core/agent-profile.js';

let home: string;
const profile = (configPath?: string): AgentProfile => ({ id: 'default', name: 'Default', version: 1, agent: 'codex', configPath });
beforeEach(async () => { home = await fs.mkdtemp(join(tmpdir(), 'agent-jira-config-')); });
afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });
async function write(path: string, content: string) { await fs.mkdir(join(path, '..'), { recursive: true }); await fs.writeFile(path, content); }
const server = (baseUrl = 'https://jira.example.test/jira') => ({ command: process.execPath, args: ['/installed/custom-jira-mcp/index.js'], env: { JIRA_BASE_URL: baseUrl } });
const env = { SPECFLOW_JIRA_MCP_SERVER: 'example-jira', SPECFLOW_JIRA_AUTH_TOOL: 'verify_session' };

it('discovers the configured user-selected Jira MCP and custom HTTPS instance URL', async () => {
  const configPath = join(home, 'config.toml');
  await write(configPath, stringify({ mcp_servers: { 'example-jira': server() } }));
  const result = await discoverAgentJira(profile(configPath), { home, env });
  expect(result).toMatchObject({ missing: [], config: { serverName: 'example-jira', instanceUrl: 'https://jira.example.test/jira', authTool: 'verify_session' } });
});
it('prefers the explicitly configured Specflow Jira URL over the Agent connection default', async () => {
  const configPath = join(home, 'config.toml');
  await write(configPath, stringify({ mcp_servers: { 'example-jira': server('https://agent-jira.example.test/jira') } }));
  const result = await discoverAgentJira(profile(configPath), { home, env: { ...env, SPECFLOW_JIRA_BASE_URL: 'https://custom-jira.example.test/instance' } });
  expect(result.config?.instanceUrl).toBe('https://custom-jira.example.test/instance');
  expect(result.config?.env?.JIRA_BASE_URL).toBe('https://custom-jira.example.test/instance');
});
it.each(['http://jira.example.test', 'https://user:pass@jira.example.test', 'https://jira.example.test?token=private', 'https://jira.example.test#fragment'])
  ('rejects unsafe Jira instance URL %s', async baseUrl => {
    const configPath = join(home, 'config.toml');
    await write(configPath, stringify({ mcp_servers: { 'example-jira': server(baseUrl) } }));
    const result = await discoverAgentJira(profile(configPath), { home, env });
    expect(result.config).toBeUndefined();
    expect(result.message).toMatch(/HTTPS Jira URL/i);
  });
it('does not fall back to any other configured server when the named Jira MCP is absent', async () => {
  const configPath = join(home, 'config.toml');
  await write(configPath, stringify({ mcp_servers: { 'other-jira': server() } }));
  const result = await discoverAgentJira(profile(configPath), { home, env });
  expect(result.config).toBeUndefined();
  expect(result.missing).toEqual(['example-jira']);
});
it('rejects a server name that cannot be represented as an MCP tool server', async () => {
  const configPath = join(home, 'config.toml');
  await write(configPath, stringify({ mcp_servers: { 'example-jira': server() } }));
  const result = await discoverAgentJira(profile(configPath), { home, env: { ...env, SPECFLOW_JIRA_MCP_SERVER: '../example-jira' } });
  expect(result.config).toBeUndefined();
});
