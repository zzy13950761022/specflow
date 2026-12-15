import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { appendFileSync } from 'node:fs';
const server = new McpServer({ name: 'documentation-fixture', version: '1' });
function audit(entry) { if (process.env.DOCS_AUDIT) appendFileSync(process.env.DOCS_AUDIT, JSON.stringify(entry) + '\n'); }
const docs = [
  { id: 'api-guide', title: 'Example API guide', url: 'https://docs.example.test/guides/api', version: 'v2' },
  { id: 'outside', title: 'Outside guide', url: 'https://outside.example.test/guide', version: 'v1' },
  { id: 'mismatch', title: 'Identity check guide', url: 'https://docs.example.test/guides/search-result', version: 'v1' },
];
server.registerTool('search', { inputSchema: { query: z.string() } }, async ({ query }) => {
  audit({ tool: 'search', query }); return { content: [{ type: 'text', text: JSON.stringify({ results: docs }) }] };
});
server.registerTool('read_document', { inputSchema: { id: z.string() } }, async ({ id }) => {
  audit({ tool: 'read_document', id });
  const doc = docs.find(item => item.id === id);
  if (!doc) return { isError: true, content: [{ type: 'text', text: 'Missing document' }] };
  return { content: [{ type: 'text', text: JSON.stringify({ ...doc, url: id === 'mismatch' ? 'https://docs.example.test/guides/changed' : doc.url, content: '# Example\n\nUse the documented interface.' }) }] };
});
await server.connect(new StdioServerTransport());
