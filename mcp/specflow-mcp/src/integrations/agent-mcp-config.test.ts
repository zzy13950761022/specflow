import { expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'smol-toml';
import { discoverAgentMcp } from './agent-mcp-config.js';
it('discovers a user-selected documentation MCP and honors a disabled override', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mcp-discovery-'));
  try {
    const configPath = join(home, 'config.toml');
    const connection = { command: process.execPath, args: [], env: { DOCUMENTATION_ORIGIN: 'https://docs.example.test' } };
    await writeFile(configPath, stringify({ mcp_servers: { 'example-docs': connection } }));
    const profile = { id: 'default', name: 'Default', agent: 'codex' as const, configPath };
    const result = await discoverAgentMcp(profile, ['example-docs'], { home, env: {} });
    expect(result.missing).toEqual([]);
    expect(result.connections?.['example-docs']).toMatchObject({ command: process.execPath, env: { DOCUMENTATION_ORIGIN: 'https://docs.example.test' } });
    await writeFile(configPath, stringify({ mcp_servers: { 'example-docs': { command: process.execPath, enabled: false } } }));
    expect((await discoverAgentMcp(profile, ['example-docs'], { home, env: {} })).missing).toEqual(['example-docs']);
  } finally { await rm(home, { recursive: true, force: true }); }
});
