import { promises as fs } from 'fs';
import { homedir } from 'os';
import { dirname, join, resolve } from 'path';
import { parse } from 'smol-toml';
import { z } from 'zod';
import type { AgentProfile } from '../core/agent-profile.js';
import { parseJsonc } from '../automation/agent-detection.js';

const Connection = z.object({ command: z.string().min(1), args: z.array(z.string()).default([]), cwd: z.string().optional(), env: z.record(z.string()).optional() });
export type McpConnection = z.infer<typeof Connection>;
export interface McpDiscovery { connections?: Record<string, McpConnection>; missing: string[]; message?: string }
export interface McpDiscoveryOptions { home?: string; env?: NodeJS.ProcessEnv }
/** Read only the selected Agent's native settings; never return credentials to the browser. */
export async function discoverAgentMcp(profile: AgentProfile, names: readonly string[], options: McpDiscoveryOptions = {}): Promise<McpDiscovery> {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const expand = (value: string): string => value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, shellName, fallback, openCodeName) => {
    const name = shellName ?? openCodeName;
    const replacement = env[name] ?? fallback;
    if (replacement === undefined) throw new Error('Environment variable ' + name + ' is unavailable to the Dashboard.');
    return replacement;
  });
  const path = (value: string, base = home) => { const expanded = expand(value); return expanded.startsWith('~/') ? join(home, expanded.slice(2)) : resolve(base, expanded); };
  let files: string[];
  if (profile.agent === 'codex') files = [profile.configPath ?? join(env.CODEX_HOME ?? join(home, '.codex'), 'config.toml')];
  else if (profile.agent === 'claude') files = [
    ...(profile.configPath ? [profile.configPath] : []),
    env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, '.claude.json') : join(home, '.claude.json'),
  ];
  else {
    const directory = join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'opencode');
    files = [
      ...(profile.configPath ? [profile.configPath] : []),
      ...(env.OPENCODE_CONFIG_DIR ? [join(env.OPENCODE_CONFIG_DIR, 'opencode.jsonc'), join(env.OPENCODE_CONFIG_DIR, 'opencode.json')] : []),
      ...(env.OPENCODE_CONFIG ? [env.OPENCODE_CONFIG] : []),
      join(directory, 'opencode.jsonc'), join(directory, 'opencode.json'),
    ];
  }
  const found = new Map<string, { raw: Record<string, unknown>; file: string }>();
  try {
    for (const candidate of [...new Set(files)]) {
      const file = path(candidate, process.cwd());
      let stat;
      try { stat = await fs.stat(file); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Native MCP configuration must be a file under 1 MB.');
      const text = await fs.readFile(file, 'utf8');
      const data = profile.agent === 'codex' ? parse(text) : parseJsonc(text);
      const entries = data[profile.agent === 'codex' ? 'mcp_servers' : profile.agent === 'claude' ? 'mcpServers' : 'mcp'];
      if (!entries || typeof entries !== 'object') continue;
      for (const [key, raw] of Object.entries(entries)) {
        const name = key.replaceAll('_', '-');
        if (!names.includes(name) || !raw || typeof raw !== 'object') continue;
        const higher = found.get(name);
        if (!higher) found.set(name, { raw: raw as Record<string, unknown>, file });
        else if (profile.agent === 'opencode') {
          const lower = raw as Record<string, unknown>;
          const environment = { ...(lower.environment as Record<string, string> ?? {}), ...(higher.raw.environment as Record<string, string> ?? {}) };
          found.set(name, { ...higher, raw: { ...lower, ...higher.raw, environment } });
        }
      }
    }
  } catch {
    return { missing: [], message: 'Cannot read the default Agent MCP configuration. Check its configuration file and reopen this dialog.' };
  }
  const missing = names.filter(name => !found.has(name) || found.get(name)!.raw.enabled === false || found.get(name)!.raw.disabled === true);
  if (missing.length) return { missing, message: 'Install and configure ' + missing.join(' and ') + ' in the default Agent, then reopen this dialog.' };
  try {
    function connection(name: string): McpConnection {
      const { raw, file } = found.get(name)!;
      if (raw.url || (raw.type && !['stdio', 'local'].includes(String(raw.type)))) throw new Error('Jira import requires local stdio MCP connections in the default Agent.');
      const command = Array.isArray(raw.command) ? raw.command[0] : raw.command;
      const args = Array.isArray(raw.command) ? raw.command.slice(1) : raw.args ?? [];
      const rawEnv = raw.env ?? raw.environment ?? {};
      const parsed = Connection.safeParse({ command, args, cwd: raw.cwd, env: rawEnv });
      if (!parsed.success) throw new Error('The default Agent has an invalid ' + name + ' connection. Check its command, arguments and environment.');
      const item = parsed.data;
      item.command = expand(item.command);
      if (item.command.startsWith('~/')) item.command = path(item.command);
      item.args = item.args.map(expand);
      item.cwd = item.cwd ? path(item.cwd, dirname(file)) : dirname(file);
      // Native MCP processes inherit parent settings too, including cookie encryption and browser options.
      const inherited = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
      item.env = { ...inherited, ...Object.fromEntries(Object.entries(item.env ?? {}).map(([key, value]) => [key, expand(value)])) };
      if (Array.isArray(raw.env_vars)) for (const key of raw.env_vars) {
        if (typeof key === 'string' && env[key] !== undefined) item.env[key] ??= env[key]!;
      }
      return item;
    }
    return { missing: [], connections: Object.fromEntries(names.map(name => [name, connection(name)])) };
  } catch (error) {
    return { missing: [], message: (error as Error).message };
  }
}
