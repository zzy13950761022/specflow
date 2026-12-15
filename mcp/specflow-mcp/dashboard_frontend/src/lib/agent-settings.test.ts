import { expect, it } from 'vitest';
import { newestAgentSettings } from './agent-settings';
it('keeps a saved language when an older settings request arrives afterwards', () => {
  const saved = { revision: 2, language: 'zh-CN' as const, profiles: [] };
  const delayed = { revision: 1, language: 'en' as const, profiles: [] };
  expect(newestAgentSettings(saved, delayed)).toBe(saved);
  expect(newestAgentSettings(delayed, saved)).toBe(saved);
  expect(newestAgentSettings(null, saved)).toBe(saved);
});
