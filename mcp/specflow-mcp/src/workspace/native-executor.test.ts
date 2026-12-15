import { afterEach, expect, test, vi } from 'vitest';
import * as adapters from '../automation/agent-adapters.js';
import { NativeWorkspaceExecutor } from './native-executor.js';
import type { WorkspaceTurn } from './application.js';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

afterEach(() => vi.restoreAllMocks());

function turn(stageId: WorkspaceTurn['stageId'] = 'spec', phase: WorkspaceTurn['phase'] = 'artifact'): WorkspaceTurn {
  return { target: { specId: 'TEST--id', scope: 'shared' }, authority: { runId: 'run', stageId, revision: 0, phase }, stageId, phase,
    profile: { id: 'agent', name: 'Codex', agent: 'codex', version: 1 }, language: 'en', cwd: '/unused', runtime: '/unused/runtime', prompt: 'Produce the stage artifact.',
    signal: new AbortController().signal, acceptanceCriteria: [], onPid: async () => {}, onSession: async () => {}, onProgress: () => {} };
}

test('native execution forwards public App Server progress through the adapter and still parses the final artifact', async () => {
  const home = await mkdtemp(join(tmpdir(), 'native-progress-'));
  const command = join(home, 'codex-fixture');
  const configPath = join(home, 'config.toml');
  const fixture = new URL('../automation/fixtures/codex-server.mjs', import.meta.url).href;
  try {
    await writeFile(command, ['#!' + process.execPath, 'process.env.SPECFLOW_FIXTURE_MODE = "progress";', 'await import(' + JSON.stringify(fixture) + ');'].join(String.fromCharCode(10)), { mode: 0o700 });
    await writeFile(configPath, '');
    vi.stubEnv('CODEX_HOME', home);
    const input = turn(); const onProgress = vi.fn();
    const result = await new NativeWorkspaceExecutor().execute({ ...input, profile: { ...input.profile, command, configPath }, cwd: home, runtime: join(home, 'runtime'), onProgress });
    expect(result).toEqual({ content: 'result' });
    expect(onProgress.mock.calls.map(([event]) => event)).toEqual([
      { type: 'message', text: 'Checking the existing API.' },
      { type: 'activity', activity: 'tool' },
      { type: 'output', characters: JSON.stringify({ content: 'partial' }).length },
    ]);
  } finally { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); }
});

function assertStrictObjects(schema: any, path = 'root') {
  if (!schema || typeof schema !== 'object') return;
  if (schema.type === 'object') {
    expect(schema.additionalProperties, path).toBe(false);
    expect([...(schema.required ?? [])].sort(), path).toEqual(Object.keys(schema.properties).sort());
    for (const [name, child] of Object.entries(schema.properties)) assertStrictObjects(child, path + '.' + name);
  }
  if (schema.items) assertStrictObjects(schema.items, path + '[]');
  for (const child of schema.anyOf ?? []) assertStrictObjects(child, path);
}

test('every native stage schema satisfies strict object requirements, including nested task and contract fields', async () => {
  vi.spyOn(adapters, 'runAgentTurn').mockImplementation(async input => {
    assertStrictObjects(input.schema);
    return { text: JSON.stringify({ content: '# Artifact' }), sessionId: 'session' };
  });
  for (const stage of ['spec', 'requirements', 'design', 'develop', 'test', 'build', 'deploy', 'ops'] as const) {
    await expect(new NativeWorkspaceExecutor().execute(turn(stage))).resolves.toMatchObject({ content: '# Artifact' });
  }
});

test('null optional structured output fields become absent fields without overwriting shared criteria', async () => {
  vi.spyOn(adapters, 'runAgentTurn').mockResolvedValue({ text: JSON.stringify({ content: '# SPEC', acceptanceCriteria: null, subtasks: null, logsSanitized: null, checklistItems: null }), sessionId: 'session' });
  expect(await new NativeWorkspaceExecutor().execute(turn())).toEqual({ content: '# SPEC' });
});
test('native stage output retains per-comment results and tolerates malformed optional answers', async () => {
  vi.spyOn(adapters, 'runAgentTurn').mockResolvedValue({ text: JSON.stringify({ content: '# Revised draft', commentResults: [
    { commentId: 'one', result: 'Removed the BO in 6.2.' },
    { commentId: 'two', result: 'First' }, { commentId: 'two', result: 'Duplicate' },
    { commentId: 'empty', result: '' }, { commentId: 'bad', result: 42 },
  ] }), sessionId: 'session' });
  expect(await new NativeWorkspaceExecutor().execute(turn())).toEqual({ content: '# Revised draft', commentResults: [{ commentId: 'one', result: 'Removed the BO in 6.2.' }] });
});
test('native output schema requires separate nonempty acceptance criterion fields', async () => {
  vi.spyOn(adapters, 'runAgentTurn').mockImplementation(async input => {
    const schema = input.schema as any;
    const criterion = schema.properties.acceptanceCriteria.anyOf[0].items;
    for (const field of ['id', 'given', 'when', 'then']) expect(criterion.properties[field]).toMatchObject({ type: 'string', minLength: 1 });
    expect(criterion.properties.when.description).toContain('trigger');
    expect(criterion.properties.then.description).toContain('expected');
    expect(input.prompt).toContain('given = precondition; when = triggering action; then = observable expected result');
    return { text: JSON.stringify({ content: '# SPEC', acceptanceCriteria: [{ id: 'AC-1', given: 'An installed plugin', when: 'Its detail is opened', then: 'The selected installation is displayed' }] }), sessionId: 'session' };
  });
  expect((await new NativeWorkspaceExecutor().execute(turn())).acceptanceCriteria?.[0].then).toBe('The selected installation is displayed');
});
test('empty expected results remain invalid even when the action text contains an outcome', async () => {
  vi.spyOn(adapters, 'runAgentTurn').mockResolvedValue({ text: JSON.stringify({ content: '# SPEC', acceptanceCriteria: [{ id: 'AC-1', given: 'An installed plugin', when: 'When opened, then display its installation', then: '' }] }), sessionId: 'session' });
  await expect(new NativeWorkspaceExecutor().execute(turn())).rejects.toMatchObject({ issues: [expect.objectContaining({ path: ['acceptanceCriteria', 0, 'then'], code: 'too_small' })] });
});

test('nullable task titles are normalized while Markdown carries contracts', async () => {
  vi.spyOn(adapters, 'runAgentTurn').mockResolvedValue({ text: JSON.stringify({ content: '# REQUIREMENTS\n\n## Contract\nvalid: boolean', acceptanceCriteria: [{ id: 'AC-1', given: 'Coupon', when: 'Validated', then: 'Discount returned' }],
    subtasks: [{ id: 'task-1', title: null, description: 'Implement validation', requirementRef: 'AC-1', files: [], dependsOn: [], testRefs: [] }],
    logsSanitized: null, checklistItems: null }), sessionId: 'session' });
  const result = await new NativeWorkspaceExecutor().execute(turn('requirements'));
  expect(result.subtasks?.[0]).toEqual({ id: 'task-1', description: 'Implement validation', requirementRef: 'AC-1', files: [], dependsOn: [], testRefs: [] });
});

test('implementation output keeps null file content as a deletion rather than an absent field', async () => {
  vi.spyOn(adapters, 'runAgentTurn').mockImplementation(async input => {
    assertStrictObjects(input.schema);
    return { text: JSON.stringify({ summary: 'Remove obsolete validation', files: [{ path: 'obsolete.ts', content: null }] }), sessionId: 'session' };
  });
  expect(await new NativeWorkspaceExecutor().execute(turn('develop', 'implementation'))).toEqual({ summary: 'Remove obsolete validation', files: [{ path: 'obsolete.ts', content: null }] });
});

test('REQUIREMENTS uses the standard Markdown output without a structured sidecar schema', async () => {
  vi.spyOn(adapters, 'runAgentTurn').mockImplementation(async input => {
    expect(input.schema).not.toHaveProperty('properties.requirementsData');
    expect(input.prompt).not.toContain('requirementsData');
    return { text: JSON.stringify({ content: '# Requirements\n\n## Interface contract\nvalid: boolean' }), sessionId: 'session' };
  });
  expect(await new NativeWorkspaceExecutor().execute(turn('requirements'))).toEqual({ content: '# Requirements\n\n## Interface contract\nvalid: boolean' });
});
