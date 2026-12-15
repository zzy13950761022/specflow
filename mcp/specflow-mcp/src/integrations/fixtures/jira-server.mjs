import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const server = new McpServer({ name: 'jira-fixture', version: '1' });
function audit(name) { if (process.env.JIRA_AUDIT) appendFileSync(process.env.JIRA_AUDIT, name + '\n'); }
server.registerTool('verify_session', { inputSchema: {} }, async () => {
  audit('verify_session');
  if (process.env.JIRA_AUTH_DELAY_MS) await new Promise(resolve => setTimeout(resolve, Number(process.env.JIRA_AUTH_DELAY_MS)));
  if (process.env.JIRA_AUTH_FAIL) return { isError: true, content: [{ type: 'text', text: 'Authentication failed private-token' }] };
  if (process.env.JIRA_AUTH_FILE) writeFileSync(process.env.JIRA_AUTH_FILE, 'ok');
  return { content: [{ type: 'text', text: 'Connection verified' }] };
});
server.registerTool('get_issue', { inputSchema: { issueKey: z.string(), fields: z.string().optional() } }, async ({ issueKey }) => {
  audit('get_issue');
  if (issueKey === 'AUTH-1') return { isError: true, content: [{ type: 'text', text: 'HTTP 401 private-token-must-not-escape' }] };
  if (issueKey === 'AUTHRETRY-1' && (!process.env.JIRA_AUTH_FILE || !existsSync(process.env.JIRA_AUTH_FILE))) return { isError: true, content: [{ type: 'text', text: 'AUTH_REQUIRED' }] };
  if (issueKey === 'WAIT-1') await new Promise(resolve => setTimeout(resolve, 10000));
  return { content: [{ type: 'text', text: JSON.stringify({ key: issueKey === 'WRONG-1' ? 'OTHER-1' : issueKey, summary: 'Shipping validation', description: 'Given an order\nThen calculate shipping', assignee: 'private-person' }) }] };
});
await server.connect(new StdioServerTransport());
