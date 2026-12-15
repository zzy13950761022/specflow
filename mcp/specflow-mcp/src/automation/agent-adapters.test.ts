import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as detection from './agent-detection.js';
import * as headless from './headless-client.js';
import { runAgentTurn } from './agent-adapters.js';
afterEach(() => vi.restoreAllMocks());
it('writes a deny-all OpenCode configuration only for selector turns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'selector-adapter-'));
  vi.spyOn(detection, 'nativeConfiguration').mockResolvedValue({ config: {}, env: {}, public: {}, models: [], model: undefined, provider: undefined, toml: undefined });
  vi.spyOn(headless, 'runHeadless').mockResolvedValue({ text: '{}', sessionId: 'one' });
  try {
    const input = { profile: { id: 'test', name: 'Test', agent: 'opencode' as const }, cwd: root, runtime: root, prompt: 'Select', schema: {}, signal: new AbortController().signal };
    await runAgentTurn({ ...input, toolPolicy: 'none' });
    expect(JSON.parse(await readFile(join(root, 'opencode.json'), 'utf8')).permission).toEqual({ '*': 'deny' });
    await runAgentTurn(input);
    expect(JSON.parse(await readFile(join(root, 'opencode.json'), 'utf8')).permission.read['*']).toBe('allow');
  } finally { await rm(root, { recursive: true, force: true }); }
});
