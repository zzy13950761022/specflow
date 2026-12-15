import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceLanguageService } from './language-service.js';
import { WorkspaceConfig } from './config.js';
import { WorkspaceStore } from './store.js';
import { WorkspaceTranslator } from './translation.js';
import { AgentSettingsStore } from '../automation/agent-settings.js';
import type { ApprovalIntent } from './models.js';
let home: string;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'sf-reading-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });
it('coalesces reading requests, retries failures and invalidates when original content changes', async () => {
  const settings = new AgentSettingsStore(home);
  await settings.save({ revision: 0, profiles: [{ id: 'fixture', name: 'Fixture', agent: 'codex' }], defaultProfileId: 'fixture' });
  let calls = 0, fail = true;
  const translator = new WorkspaceTranslator(async turn => {
    calls++;
    if (fail) throw new Error('Model unavailable');
    const segments = JSON.parse(turn.prompt.split('Segments:\n')[1]);
    return { sessionId: 'translation', text: JSON.stringify({ segments: segments.map((s: { id: string; text: string }) => ({ ...s, text: s.text.replaceAll('Install', '安装').replaceAll('Read', '查阅') })) }) };
  });
  const service = new WorkspaceLanguageService(new WorkspaceConfig(home), settings, translator), store = new WorkspaceStore(join(home, 'checkout'));
  const spec = await store.createSpec({ ticketId: 'READ-1', title: 'Untouched' });
  const target = { specId: spec.specId, scope: 'shared' as const };
  const read = (value = 'Install plugin') => service.read(store, target, 'local', value, 'markdown', 'zh-CN');
  const failed = await read(); expect(failed.translation.status).toBe('failed'); expect(failed.value).toBe('Install plugin');
  fail = false;
  const results = await Promise.all([read(), read()]); expect(calls).toBe(2); expect(results[0].value).toBe('安装 plugin');
  await read(); expect(calls).toBe(2);
  await read('Read plugin'); expect(calls).toBe(3);
  const original = await service.read(store, target, 'local', 'Install plugin', 'markdown', 'en'); expect(original.value).toBe('Install plugin'); expect(calls).toBe(3);
  const path = store.localPath(target, 'translations/zh-CN');
  for (const file of await readdir(path)) await writeFile(join(path, file), 'corrupt cache');
  expect((await read()).translation.status).toBe('translated'); expect(calls).toBe(4);
});

it('publishes only Markdown and leaves workflow and log data unchanged', async () => {
  const settings = new AgentSettingsStore(home);
  const profile = { id: 'fixture', name: 'Fixture', agent: 'codex' as const, version: 1 };
  await settings.save({ revision: 0, profiles: [profile], defaultProfileId: profile.id });
  let calls = 0;
  const translator = new WorkspaceTranslator(async turn => {
    calls++;
    const segments = JSON.parse(turn.prompt.split('Segments:\n')[1]);
    return { sessionId: 'publication', text: JSON.stringify({ segments: segments.map((segment: { id: string; text: string }) => ({ ...segment, text: segment.text.replace('中文草稿', 'English Markdown').replace('条件', 'Given').replace('动作', 'Action').replace('结果', 'Result').replace('完成', 'Complete') })) }) };
  });
  const service = new WorkspaceLanguageService(new WorkspaceConfig(home), settings, translator);
  const store = new WorkspaceStore(join(home, 'checkout'));
  const spec = await store.createSpec({ ticketId: 'PUBLISH-1', title: 'Publication' });
  const target = { specId: spec.specId, scope: 'shared' as const };
  const prefix = store.flowRelativePath(target) + '/';
  const workflow = JSON.stringify({ acceptanceCriteria: [{ id: 'AC1', given: '条件', when: '动作', then: '结果' }] });
  const log = JSON.stringify({ summary: '完成' });
  const files = {
    [prefix + 'artifacts/spec.md']: Buffer.from('# 中文草稿').toString('base64'),
    [prefix + 'workflow.json']: Buffer.from(workflow).toString('base64'),
    [prefix + 'impl-logs/task.json']: Buffer.from(log).toString('base64'),
  };
  const intent = { target, files, originalFiles: files, publicationProfile: profile } as ApprovalIntent;

  const published = await service.publication(store, 'local', intent);

  expect(calls).toBe(1);
  expect(Buffer.from(published[prefix + 'artifacts/spec.md']!, 'base64').toString()).toBe('# English Markdown');
  expect(Buffer.from(published[prefix + 'workflow.json']!, 'base64').toString()).toBe(workflow);
  expect(Buffer.from(published[prefix + 'impl-logs/task.json']!, 'base64').toString()).toBe(log);
});
