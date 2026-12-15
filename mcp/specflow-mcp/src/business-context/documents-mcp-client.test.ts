import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'smol-toml';
import { AgentSettingsStore } from '../automation/agent-settings.js';
import { DocumentsMcpClient } from './documents-mcp-client.js';

let home: string; let settings: AgentSettingsStore; let env: NodeJS.ProcessEnv; let audit: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'documents-mcp-client-')); audit = join(home, 'calls'); settings = new AgentSettingsStore(home);
  const configPath = join(home, 'codex.toml');
  await writeFile(configPath, stringify({ mcp_servers: { 'example-docs': { command: process.execPath,
    args: [fileURLToPath(new URL('./fixtures-documents-mcp.mjs', import.meta.url))], env: { DOCS_AUDIT: audit } } } }));
  await settings.save({ revision: 0, defaultProfileId: 'local', profiles: [{ id: 'local', name: 'Local', agent: 'codex', configPath }] });
  env = { ...process.env, SPECFLOW_DOCUMENTS_MCP_SERVER: 'example-docs', SPECFLOW_DOCUMENTS_ALLOWED_ORIGINS: 'https://docs.example.test' };
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });
const client = () => new DocumentsMcpClient({ env, discovery: { home, env }, settings, requestTimeoutMs: 1500, overallTimeoutMs: 5000 });
it('searches and reads through the selected Agent MCP, filtering results by configured HTTPS origins', async () => {
  const run = client().createRun(new AbortController().signal);
  const results = await run.search(['API contract']);
  expect(results).toHaveLength(2);
  expect(results.map(item => item.source.documentId)).toEqual(['api-guide', 'mismatch']);
  expect(results.every(item => item.source.provider === 'example-docs' && item.source.url.startsWith('https://docs.example.test/'))).toBe(true);
  const fetched = await run.fetch([results[0]]);
  expect(fetched[0]).toMatchObject({ source: results[0].source, markdown: '# Example\n\nUse the documented interface.' });
  expect(fetched[0].contentLength).toBe(fetched[0].markdown.length);
  expect(fetched[0].contentHash).toMatch(/^[a-f0-9]{64}$/);
  const calls = (await readFile(audit, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(calls).toEqual([{ tool: 'search', query: 'API contract' }, { tool: 'read_document', id: 'api-guide' }]);
});
it('rejects a document whose identity changes between search and original read', async () => {
  const run = client().createRun(new AbortController().signal), results = await run.search(['identity']);
  await expect(run.fetch([results.find(item => item.source.documentId === 'mismatch')!])).rejects.toThrow(/identity changed/i);
});
it('does not use any provider when document search is not configured', async () => {
  const run = new DocumentsMcpClient({ env: {}, settings }).createRun(new AbortController().signal);
  await expect(run.search(['query'])).rejects.toThrow(/configure a documentation MCP/i);
});
