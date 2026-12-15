import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AgentTurn } from '../automation/agent-adapters.js';
import { collectTranslatable, translationHash, translationNeedsEnglish, WorkspaceTranslator, type TranslationInput } from './translation.js';
let runtime: string;
beforeEach(async () => { runtime = await mkdtemp(join(tmpdir(), 'sf-translation-')); });
afterEach(async () => { vi.useRealTimers(); await rm(runtime, { recursive: true, force: true }); });
const profile = { id: 'fixture', name: 'Fixture', agent: 'codex' as const, version: 1 };
const tick = String.fromCharCode(96), fence = tick.repeat(3);
const input = (value: unknown, overrides: Partial<TranslationInput> = {}): TranslationInput => ({ value, kind: 'markdown', language: 'zh-CN', profile, runtime, repositories: [], ...overrides });
function segments(turn: AgentTurn): Array<{ id: string; text: string }> { return JSON.parse(turn.prompt.split('Segments:\n')[1]); }
function model(map: (text: string) => string, inspect?: (turn: AgentTurn) => void) {
  return async (turn: AgentTurn) => { inspect?.(turn); return { text: JSON.stringify({ segments: segments(turn).map(segment => ({ ...segment, text: map(segment.text) })) }), sessionId: 'independent-translation' }; };
}
it('allows archive translation to finish after the former two-minute limit', async () => {
  vi.useFakeTimers();
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const translator = new WorkspaceTranslator(async turn => {
    started();
    await new Promise(resolve => setTimeout(resolve, 180_000));
    expect(turn.signal.aborted).toBe(false);
    return { text: JSON.stringify({ segments: [{ id: '$', text: 'Install plugin' }] }), sessionId: 'translation' };
  });
  const work = translator.translate(input('安装 plugin', { language: 'en' }));
  await ready;
  await vi.advanceTimersByTimeAsync(180_000);
  expect(await work).toBe('Install plugin');
  expect(vi.getTimerCount()).toBe(0);
});
it.each([['en', '归档翻译超时'], ['zh-CN', '阅读翻译超时']] as const)('reports the %s translation timeout explicitly', async (language, message) => {
  vi.useFakeTimers();
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const translator = new WorkspaceTranslator(async turn => {
    started();
    return new Promise<{ text: string; sessionId: string }>((_resolve, reject) => {
      turn.signal.addEventListener('abort', () => reject(new Error('Codex turn cancelled.')), { once: true });
    });
  });
  const work = translator.translate(input('安装 plugin', { language }));
  const rejected = expect(work).rejects.toThrow(message);
  await ready;
  await vi.advanceTimersByTimeAsync(600_000);
  await rejected;
  expect(vi.getTimerCount()).toBe(0);
});
it('preserves cancellation errors that occur before the translation deadline', async () => {
  const translator = new WorkspaceTranslator(async () => { throw new Error('Codex turn cancelled.'); });
  await expect(translator.translate(input('安装 plugin', { language: 'en' }))).rejects.toThrow('Codex turn cancelled.');
});
it('translates natural-language titles in inline and reference links without changing destinations', async () => {
  const source = '[Docs](guide.md "查看详情")\n[ref]: guide.md "查看详情"\n';
  expect(translationNeedsEnglish(source, 'markdown')).toBe(true);
  const translator = new WorkspaceTranslator(model(text => text.replaceAll('查看详情', 'View details')));
  expect(await translator.translate(input(source, { language: 'en' }))).toBe(source.replaceAll('查看详情', 'View details'));
});
it('translates prose and link labels while strictly protecting code and source references', async () => {
  const source = '# Install plugin and extension\nRead [guide](https://example.com/a_(b)) using PluginDefinition, src/中文.ts and TASK-73558.\n' + fence + 'ts\nconst 中文 = "plugin";\n' + fence + '\nUse ' + tick + '中文代码' + tick + ' and CustomHook.';
  const translator = new WorkspaceTranslator(model(text => text.replace('Install', '安装').replace('guide', '指南').replace('Read', '阅读').replace('Use', '使用'), turn => {
    expect(turn.prompt).toContain('For example, keep “plugin” and “extension” as written');
    expect(turn.prompt).toContain('Do not use tools');
    expect(turn.prompt).not.toContain('const 中文');
    expect(turn.sessionId).toBeUndefined(); expect(turn.writable).toBe(false); expect(turn.timeoutMs).toBe(600_000);
  }));
  const translated = await translator.translate(input(source, { repositories: [{ repoId: 'code', name: 'Code', context: 'The API uses ' + tick + 'CustomHook' + tick + '.' }] }));
  expect(translated).toBe(source.replace('Install', '安装').replace('guide', '指南').replace('Read', '阅读').replace('Use', '使用'));
});
it('publishes Chinese prose as English but retains Chinese code and paths', async () => {
  const source = '安装插件到 src/中文.ts。\n' + fence + 'js\nconst 中文 = 1;\n' + fence;
  const translator = new WorkspaceTranslator(model(text => text.replace('安装插件到', 'Install the plugin in').replace('。', '.'), turn => expect(turn.prompt).toContain('Do not retain Chinese prose or Chinese terminology')));
  expect(translationNeedsEnglish(source, 'markdown')).toBe(true);
  expect(await translator.translate(input(source, { language: 'en' }))).toBe('Install the plugin in src/中文.ts.\n' + fence + 'js\nconst 中文 = 1;\n' + fence);
});
it('does not request a model for already-English publication prose', async () => {
  const translator = new WorkspaceTranslator(async () => { throw new Error('Unexpected agent call'); });
  const source = 'Install plugin.\n~~~js\nconst 中文 = 1;\n~~~\n    中文代码\n';
  expect(translationNeedsEnglish(source, 'markdown')).toBe(false);
  expect(await translator.translate(input(source, { language: 'en' }))).toBe(source);
});
it('selects workflow prose and leaves metadata, identities, references and evidence unchanged', async () => {
  const value = { specId: '中文ID', title: '原始元数据', description: '元数据', unknown: { comment: '未知字段' }, acceptanceCriteria: [{ id: 'AC1', given: '条件', when: '动作', then: '结果' }], stages: [{ id: 'develop', gate: { status: 'approved', comment: '同意' }, subtasks: [{ id: 'T1', title: '任务', description: '实施', prompt: '指令', requirementRef: 'AC1', files: ['中文.ts'], review: { comment: '通过', codeFingerprint: 'abc' }, reviewHistory: [{ comment: '历史' }] }], artifact: { items: [{ id: 'C1', description: '部署', checked: false }] }, evidence: { output: '原始日志' } }] };
  expect(collectTranslatable(value, 'workflow').map(s => s.text)).toEqual(['条件', '动作', '结果', '同意', '任务', '实施', '指令', '通过', '历史', '部署']);
  const translated = await new WorkspaceTranslator(model(() => 'Translated')).translate(input(value, { kind: 'workflow', language: 'en' })) as typeof value;
  expect(translated.specId).toBe(value.specId); expect(translated.title).toBe(value.title); expect(translated.description).toBe(value.description);
  expect(translated.stages[0].subtasks[0].files).toEqual(['中文.ts']); expect(translated.stages[0].evidence.output).toBe('原始日志');
  expect(translated.stages[0].subtasks[0].review.comment).toBe('Translated'); expect(translated.unknown).toEqual(value.unknown);
  expect(value.stages[0].subtasks[0].review.comment).toBe('通过');
});
it('translates log prose without changing signatures and artifact names', async () => {
  const value = { id: 'L1', summary: '完成', artifacts: { functions: [{ name: '中文方法', signature: '中文方法()', purpose: '处理请求', location: '中文.ts' }], integrations: [{ description: '连接', dataFlow: '流转', frontendComponent: '原始名称' }] } };
  expect(collectTranslatable(value, 'log').map(s => s.text)).toEqual(['完成', '处理请求', '连接', '流转']);
  const translated = await new WorkspaceTranslator(model(() => 'English')).translate(input(value, { language: 'en', kind: 'log' })) as typeof value;
  expect(translated.artifacts.functions[0]).toEqual({ ...value.artifacts.functions[0], purpose: 'English' }); expect(translated.artifacts.integrations[0].frontendComponent).toBe('原始名称');
});
it.each(['omit', 'duplicate', 'rename'] as const)('rejects agents that %s protected placeholders', async mode => {
  const translator = new WorkspaceTranslator(model(text => { const token = text.match(/SPECFLOW_PROTECTED_[A-Za-z0-9_]+_END/)![0]; return text.replace(token, mode === 'omit' ? '' : mode === 'duplicate' ? token + token : token.replace('_END', '_CHANGED')); }));
  await expect(translator.translate(input('Install ' + tick + 'plugin' + tick))).rejects.toThrow(/protected/i);
});
it.each(['zh-CN', 'en'] as const)('leaves terminology available for fluent %s translation', async language => {
  const translator = new WorkspaceTranslator(model(() => language === 'zh-CN' ? '查看 extensions 的状态；这些 extensions 属于该版本。' : 'Inspect extensions; these extensions belong to this version.'));
  const source = language === 'zh-CN' ? 'Inspect extensions belonging to this version.' : '查看属于该版本的 extensions。';
  expect(await translator.translate(input(source, { language }))).toBe(language === 'zh-CN' ? '查看 extensions 的状态；这些 extensions 属于该版本。' : 'Inspect extensions; these extensions belong to this version.');
});
it('leaves repository terms and ordinary words available while keeping Markdown strictly protected', async () => {
  const translator = new WorkspaceTranslator(model(text => text.replace('Inspect it for Commerce.', '检查其商业用途。'), turn => {
    expect(segments(turn)[0].text).toContain('Inspect it for Commerce.');
  }));
  expect(await translator.translate(input('# Inspect it for Commerce.', { repositories: [{ repoId: 'code', name: 'Commerce', context: tick + 'it' + tick + ' ' + tick + 'for' + tick + ' ' + tick + 'Commerce' + tick }] }))).toBe('# 检查其商业用途。');
});
it.each(['omit', 'rename', 'unknown', 'foreign'] as const)('rejects %s strictly protected placeholders', async mode => {
  const translator = new WorkspaceTranslator(model(text => {
    const token = text.match(/SPECFLOW_PROTECTED_[A-Za-z0-9_]+_END/)![0];
    return mode === 'omit' ? text.replace(token, '') : mode === 'rename' ? text.replace(token, token.replace('_END', '_CHANGED')) : text + ' ' + (mode === 'unknown' ? token.replace('_0_END', '_999_END') : 'SPECFLOW_PROTECTED_foreign_0_END');
  }));
  await expect(translator.translate(input('Inspect src/app.ts.'))).rejects.toThrow(/protected/i);
});
it.each(['src/app.ts', 'TASK-73558', 'https://example.com/docs', 'PluginDefinition', tick + 'npm test' + tick, '# Heading'] as const)('rejects repeated immutable content: %s', async source => {
  const translator = new WorkspaceTranslator(model(text => {
    const token = text.match(/SPECFLOW_PROTECTED_[A-Za-z0-9_]+_END/)![0];
    return text + token;
  }));
  await expect(translator.translate(input(source))).rejects.toThrow(/protected/i);
});
it.each(['missing', 'duplicate', 'unknown', 'empty', 'extra-key'] as const)('rejects %s segment output', async mode => {
  const translator = new WorkspaceTranslator(async turn => { const original = segments(turn); const result = mode === 'missing' ? [] : mode === 'duplicate' ? [...original, ...original] : mode === 'unknown' ? [{ id: 'unknown', text: 'Translated' }] : mode === 'empty' ? original.map(s => ({ ...s, text: '' })) : original.map(s => ({ ...s, extra: true })); return { text: JSON.stringify({ segments: result }), sessionId: 'translation' }; });
  await expect(translator.translate(input('安装', { language: 'en' }))).rejects.toThrow();
});
it('rejects residual Chinese prose in English output', async () => {
  await expect(new WorkspaceTranslator(model(text => text.replace('安装', 'Install but 仍然中文'))).translate(input('安装 plugin', { language: 'en' }))).rejects.toThrow(/Chinese/i);
});
it('provides content hashes for cache identity', () => {
  expect(translationHash({ a: 'English' })).toBe(translationHash({ a: 'English' })); expect(translationHash({ a: 'English' })).not.toBe(translationHash({ a: '中文' }));
});

it('translates indented list prose instead of treating it as source code', async () => {
  const source = '- Parent\n    - 安装 plugin\n    - 验证 extension';
  const translator = new WorkspaceTranslator(model(text => text.replace('安装', 'Install').replace('验证', 'Verify')));
  expect(await translator.translate(input(source, { language: 'en' }))).toBe('- Parent\n    - Install plugin\n    - Verify extension');
});

it('delegates plural business terminology to the translation agent', async () => {
  const source = 'Install plugins and extensions';
  const translator = new WorkspaceTranslator(model(text => text.replace('Install', '安装').replace('plugins', '插件').replace('extensions', '扩展')));
  expect(await translator.translate(input(source))).toBe('安装 插件 and 扩展');
});

it('translates reference prose while preserving Host marker identity, snapshot hash and URLs', async () => {
  const hash = 'a'.repeat(64), url = 'https://docs.example.test/guides/plugin-packaging';
  const start = '<!-- specflow:references:v1 snapshot=' + hash + ' -->', end = '<!-- /specflow:references -->';
  const source = start + '\n\n### 引用说明\n\n本阶段未新增外部资料。\n\n- [Plugin Service](' + url + ')\n\n' + end;
  const translator = new WorkspaceTranslator(model(text => text.replaceAll('引用说明', 'References').replaceAll('本阶段未新增外部资料。', 'No external material was added.').replaceAll('specflow:references', 'changed:references')));
  const translated = await translator.translate(input(source, { language: 'en' }));
  expect(translated).toBe(source.replace('引用说明', 'References').replace('本阶段未新增外部资料。', 'No external material was added.'));
});
