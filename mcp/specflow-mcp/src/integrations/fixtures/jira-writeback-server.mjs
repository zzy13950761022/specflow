import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const server = new McpServer({ name: 'jira-writeback-fixture', version: '1' });
const statusPath = process.env.JIRA_AUDIT + '.status';
function statuses() { try { return JSON.parse(readFileSync(statusPath, 'utf8')); } catch { return {}; } }
server.registerTool('get_issue', { inputSchema: { issue_key: z.string(), fields: z.string().optional() } }, async ({ issue_key, fields }) => {
  if (issue_key === 'AUTHSTATUS-1' || issue_key === 'READBACKAUTH-1' && statuses()[issue_key]) return { isError: true, content: [{ type: 'text', text: 'AUTH_REQUIRED private-cookie' }] };
  return { content: [{ type: 'text', text: JSON.stringify(fields === 'status' ? { key: issue_key, fields: { status: { name: statuses()[issue_key] ?? 'Open' } } } : { key: issue_key, summary: 'Reviewed feature', description: 'Requirements' }) }] };
});
server.registerTool('get_transitions', { inputSchema: { issue_key: z.string() } }, async ({ issue_key }) => ({ content: [{ type: 'text', text: JSON.stringify({ transitions: [['141', 'In Progress'], ['41', 'In Review'], ['81', 'Resolved']].map(([id, name]) => ({ id, name: 'Action ' + id, to: { name }, ...(issue_key === 'REQUIRES-1' ? { fields: { resolution: { required: true } } } : {}) })) }) }] }));
server.registerTool('transition_issue', { inputSchema: { issue_key: z.string(), transition_id: z.string().optional(), transition_name: z.string().optional(), resolution: z.string().optional(), comment: z.string().optional() } }, async ({ issue_key, transition_id }) => {
  if (process.env.JIRA_AUDIT) appendFileSync(process.env.JIRA_AUDIT, JSON.stringify({ issue_key, transition_id }) + String.fromCharCode(10));
  if (issue_key === 'DENIEDSTATUS-1') return { isError: true, content: [{ type: 'text', text: 'HTTP 403 private-token' }] };
  if (issue_key === 'UNKNOWNSTATUS-1') return { content: [{ type: 'text', text: 'Unknown acknowledgement private-token' }] };
  writeFileSync(statusPath, JSON.stringify({ ...statuses(), [issue_key]: { '141': 'In Progress', '41': 'In Review', '81': 'Resolved' }[transition_id] }));
  return { content: [{ type: 'text', text: 'Successfully transitioned issue' }] };
});
server.registerTool('add_comment', { inputSchema: { issue_key: z.string(), comment: z.string() } }, async ({ issue_key, comment }) => {
  if (process.env.JIRA_AUDIT) appendFileSync(process.env.JIRA_AUDIT, JSON.stringify({ issue_key, comment }) + String.fromCharCode(10));
  if (process.env.JIRA_TARGET_AUDIT) appendFileSync(process.env.JIRA_TARGET_AUDIT, process.env.JIRA_BASE_URL + String.fromCharCode(10));
  if (issue_key === 'AUTH-1') return { isError: true, content: [{ type: 'text', text: 'AUTH_REQUIRED private-cookie' }] };
  if (issue_key === 'DENIED-1') return { isError: true, content: [{ type: 'text', text: 'HTTP 403 private-token' }] };
  if (issue_key === 'WAIT-1') await new Promise(resolve => setTimeout(resolve, 5000));
  if (issue_key === 'UNKNOWN-1') return { content: [{ type: 'text', text: 'Unexpected response private-data' }] };
  if (issue_key.startsWith('AMBIGUOUS-')) return { isError: true, content: [{ type: 'text', text: 'Error adding comment to ' + issue_key + ': connection reset' }] };
  return { content: [{ type: 'text', text: JSON.stringify({ id: '10001' }) }] };
});
await server.connect(new StdioServerTransport());
