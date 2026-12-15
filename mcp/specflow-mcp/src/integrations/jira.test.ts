import { afterEach, beforeEach, expect, it } from 'vitest';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { JiraIntegration } from './jira.js';
let root: string;
let jira: JiraIntegration;
const fixture = fileURLToPath(new URL('./fixtures/jira-server.mjs', import.meta.url));
async function createConfiguredJira(fail = false) {
  const connection = { command: process.execPath, args: [fixture], env: { JIRA_AUDIT: join(root, 'auth-calls'), JIRA_AUTH_FILE: join(root, 'session'), ...(fail ? { JIRA_AUTH_FAIL: '1' } : {}) } };
  const config = join(root, 'configured-jira.json');
  await fs.writeFile(config, JSON.stringify({ ...connection, serverName: 'custom-jira', instanceUrl: 'https://jira.example.test', authTool: 'verify_session' }));
  return new JiraIntegration(config, 1500, 1500);
}
beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'jira-import-'));
  const config = join(root, 'jira-mcp.json');
  await fs.writeFile(config, JSON.stringify({ command: process.execPath, args: [fixture], env: { JIRA_AUDIT: join(root, 'calls') },
    serverName: 'fixture-jira', instanceUrl: 'https://jira.example.test' }));
  jira = new JiraIntegration(config, 1500);
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });
it('reports a missing connection without starting a process', async () => {
  expect(await new JiraIntegration(join(root, 'missing')).status()).toEqual({ configured: false });
});
it('imports only the matching issue through the read tool and omits private metadata', async () => {
  expect(await jira.issue(' test-12 ')).toEqual({ key: 'TEST-12', summary: 'Shipping validation', description: 'Given an order\nThen calculate shipping' });
  expect(await fs.readFile(join(root, 'calls'), 'utf8')).toBe('get_issue\n');
});
it('rejects invalid keys before launching the MCP', async () => {
  await expect(jira.issue('../etc/passwd')).rejects.toThrow(/Ticket ID/); await expect(fs.stat(join(root, 'calls'))).rejects.toThrow();
});
it('does not attach another ticket to the request', async () => { await expect(jira.issue('WRONG-1')).rejects.toThrow(/different ticket/); });
it('returns generic authentication errors without forwarding raw credentials or server text', async () => {
  await expect(jira.issue('AUTH-1')).rejects.toThrow('Jira authentication failed (401). Update the Jira MCP credentials and retry.');
});
it('bounds slow lookups and closes the process', async () => { await expect(jira.issue('WAIT-1')).rejects.toThrow(/timed out/); });
it('reads snake-case Jira tools and omits private formatted metadata', async () => {
  expect(await jira.status()).toEqual({ configured: true, authenticationAvailable: true });
  expect(await jira.issue('TEAM-1')).toEqual({ key: 'TEAM-1', summary: 'Shipping validation', description: 'Given an order\nThen calculate shipping' });
  await expect(jira.issue('WRONG-1')).rejects.toThrow(/different ticket/);
});
it('uses an optional configured authentication tool before retrying a protected read', async () => {
  const configured = await createConfiguredJira();
  await expect(configured.issue('AUTHRETRY-1')).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  await expect(fs.readFile(join(root, 'auth-calls'), 'utf8')).resolves.toBe('get_issue\n');
  expect(await Promise.all([configured.authenticate(), configured.authenticate()])).toEqual([{ authenticated: true }, { authenticated: true }]);
  expect((await configured.issue('AUTHRETRY-1')).key).toBe('AUTHRETRY-1');
  expect((await fs.readFile(join(root, 'auth-calls'), 'utf8')).trim().split('\n')).toEqual(['get_issue', 'verify_session', 'get_issue']);
});
it('does not reuse an in-flight authentication result when the configured tool changes', async () => {
  const config = join(root, 'changing-auth-tool.json');
  const connection = { command: process.execPath, args: [fixture], env: { JIRA_AUTH_DELAY_MS: '350' }, serverName: 'custom-jira', instanceUrl: 'https://jira.example.test', authTool: 'verify_session' };
  await fs.writeFile(config, JSON.stringify(connection));
  const configured = new JiraIntegration(config, 1500);
  const first = configured.authenticate();
  await new Promise(resolve => setTimeout(resolve, 25));
  await fs.writeFile(config, JSON.stringify({ ...connection, authTool: 'missing_auth_check' }));
  await expect(configured.authenticate()).rejects.toThrow('The configured Jira authentication tool is unavailable or requires unsupported arguments.');
  await expect(first).resolves.toEqual({ authenticated: true });
});
it('does not treat a failed configured authentication tool as a successful connection', async () => {
  await expect((await createConfiguredJira(true)).authenticate()).rejects.toThrow('Jira MCP authentication failed. Update its credentials and retry.');
});
it('normalizes nested Jira fields and empty descriptions', async () => {
  const config = join(root, 'nested.json');
  await fs.writeFile(config, JSON.stringify({ command: process.execPath, args: [fixture], env: { JIRA_AUDIT: join(root, 'nested-calls') }, serverName: 'fixture-jira', instanceUrl: 'https://jira.example.test' }));
  expect(await new JiraIntegration(config, 1500).issue('JSON-1')).toMatchObject({ key: 'JSON-1', summary: 'Shipping validation' });
});
