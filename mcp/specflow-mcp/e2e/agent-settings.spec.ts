import { test, expect, type Page } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { AgentSettings } from '../src/core/agent-profile';

// Build the dashboard before running. API mocks avoid accessing local settings.
let server: Server;
let baseURL: string;
const root = fileURLToPath(new URL('../dashboard_frontend/dist/', import.meta.url));
test.beforeAll(async () => {
  server = createServer(async (request, response) => {
    const file = request.url?.startsWith('/assets/') ? request.url.slice(1) : 'index.html';
    response.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html');
    try { response.end(await readFile(root + file)); } catch { response.statusCode = 404; response.end(); }
  });
  await new Promise<void>((resolve, reject) => { server.on('error', reject); server.listen(0, '127.0.0.1', resolve); });
  baseURL = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
});
test.afterAll(async () => { await new Promise<void>((resolve) => server?.close(() => resolve())); });

async function openSettings(page: Page, initial?: Omit<AgentSettings, 'language'> & Partial<Pick<AgentSettings, 'language'>>) {
  let settings: AgentSettings = initial ? { ...initial, language: initial.language ?? 'en' } : { revision: 0, language: 'en', profiles: [{ id: 'existing', name: 'Work Codex', agent: 'codex', version: 1 }], defaultProfileId: 'existing' };
  const saved: AgentSettings[] = [];
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = [];
    if (path === '/api/agents/settings') {
      if (route.request().method() === 'PUT') { settings = { ...route.request().postDataJSON(), revision: settings.revision + 1 }; saved.push(settings); }
      body = settings;
    }
    if (path === '/api/agents/detect') body = { available: true, command: 'codex', version: 'codex test', model: 'local-model', models: [{ id: 'local-model', label: 'Local model' }], installations: [{ command: 'codex', label: 'PATH' }] };
    if (path === '/api/agents/detect' && route.request().postDataJSON().configPath) body = { ...(body as object), model: route.request().postDataJSON().configPath === '/config/one' ? 'gpt-6.1-sol' : 'gpt-6-sol' };
    if (path === '/api/agents/test') body = { ok: true, checks: [{ name: 'Connection', status: 'passed', message: 'Connected' }] };
    await route.fulfill({ json: body });
  });
  await page.goto(baseURL);
  await page.getByRole('button', { name: 'Settings', exact: false }).click();
  await page.getByRole('menuitem', { name: 'Agent settings', exact: true }).click();
  await expect(page.getByLabel('User default')).toBeVisible();
  return saved;
}

test('Add stages a configuration, Cancel discards it, and only Save settings persists', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 900, height: 960 });
  const saved = await openSettings(page);
  await expect(page.getByRole('button', { name: 'Edit Work Codex', exact: true })).toBeVisible();
  await expect(page.getByLabel('Agent', { exact: true })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('configuration-list.png') });
  await page.getByRole('button', { name: 'Add configuration', exact: true }).click();
  await expect(page.getByLabel('Agent', { exact: true })).toBeVisible();
  await expect(page.getByLabel('User default')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save settings', exact: true })).toHaveCount(0);
  await page.getByText('Advanced settings', { exact: true }).click();
  await page.getByLabel('Configuration name').fill('Discard me');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByText('Discard me', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Add configuration', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Test connection', exact: true })).toBeEnabled();
  await page.getByText('Advanced settings', { exact: true }).click();
  await page.getByLabel('Configuration name').fill('New config');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Edit New config', exact: true })).toBeVisible();
  expect(saved).toHaveLength(0);
  await page.getByRole('button', { name: 'User default', exact: true }).click();
  await page.getByRole('option', { name: 'New config · Codex · local-model', exact: true }).click();
  await page.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Settings saved.', { exact: true })).toHaveCount(0);
  expect(saved).toHaveLength(1);
  expect(saved[0].profiles.map((profile) => profile.name)).toEqual(['Work Codex', 'New config']);
  expect(saved[0].defaultProfileId).toBe(saved[0].profiles[1].id);
});

test('Edit returns from either back button with its draft, and deleting the default clears it', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 900, height: 960 });
  const saved = await openSettings(page);
  await page.getByRole('button', { name: 'Edit Work Codex', exact: true }).click();
  await expect(page.locator('.dialog-footer').getByRole('button')).toHaveText(['Back to overview']);
  await expect(page.getByLabel('Agent', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Model', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Test connection', exact: true })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('edit-configuration.png') });
  await page.getByRole('button', { name: 'Test connection', exact: true }).click();
  await expect(page.getByText('Connection checks passed.', { exact: true })).toBeVisible();
  await page.getByText('Advanced settings', { exact: true }).click();
  for (const label of ['Configuration name', 'Provider', 'Base URL', 'Credential environment variable', 'Command', 'Config path', 'Installation']) await expect(page.getByLabel(label, { exact: true })).toBeVisible();
  await page.getByLabel('Configuration name').fill('Renamed config');
  await page.getByRole('button', { name: 'Back to configurations', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Edit Renamed config', exact: true })).toBeVisible();
  expect(saved).toHaveLength(0);
  await page.getByRole('button', { name: 'Edit Renamed config', exact: true }).click();
  await page.getByText('Advanced settings', { exact: true }).click();
  await page.getByLabel('Configuration name').fill('Final config');
  await page.getByRole('button', { name: 'Back to overview', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Edit Final config', exact: true })).toBeVisible();
  expect(saved).toHaveLength(0);
  await page.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Settings saved.', { exact: true })).toHaveCount(0);
  expect(saved[0].profiles[0].name).toBe('Final config');
  await page.getByRole('button', { name: 'Settings', exact: false }).click();
  await page.getByRole('menuitem', { name: 'Agent settings', exact: true }).click();
  await page.getByRole('button', { name: 'Delete Final config', exact: true }).click();
  await expect(page.getByRole('button', { name: 'User default', exact: true })).toHaveText('No default▼');
  await expect(page.getByRole('button', { name: 'Edit Final config', exact: true })).toHaveCount(0);
  expect(saved).toHaveLength(1);
  await page.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(() => saved.length).toBe(2);
  expect(saved[1].profiles).toEqual([]);
  expect(saved[1].defaultProfileId).toBeUndefined();
});


test('all settings dropdowns work inside the modal, including keyboard and model selection', async ({ page }) => {
  const saved = await openSettings(page);
  await expect(page.locator('dialog select')).toHaveCount(0);
  const userDefault = page.getByRole('button', { name: 'User default', exact: true });
  const language = page.getByRole('button', { name: 'Agent language', exact: true });
  await expect(language).toHaveText('English▼');
  await language.click();
  await expect(page.getByRole('option', { name: 'English', exact: true })).toHaveAttribute('aria-selected', 'true');
  const chinese = page.getByRole('option', { name: /^Chinese/ });
  await expect(chinese).toBeEnabled(); await expect(chinese).not.toContainText('Coming soon');
  await page.keyboard.press('End');
  await expect(chinese).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(language).toHaveText('Chinese▼');
  await userDefault.click();
  await expect(page.locator('dialog [role="listbox"]')).toBeVisible();
  await page.getByRole('option', { name: 'No default', exact: true }).click();
  await expect(userDefault).toHaveText('No default▼');
  await page.getByRole('button', { name: 'Edit Work Codex', exact: true }).click();
  const agent = page.getByRole('button', { name: 'Agent', exact: true });
  await agent.click();
  await expect(page.getByRole('option')).toHaveText(['Codex', 'Claude Code', 'OpenCode']);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await expect(agent).toBeFocused();
  await agent.click();
  await page.getByRole('option', { name: 'Claude Code', exact: true }).click();
  await expect(agent).toHaveText('Claude Code▼');
  const model = page.getByRole('button', { name: 'Model', exact: true });
  await expect(model).toBeEnabled();
  await model.click();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(model).toHaveText('Local model▼');
  await model.click();
  await page.getByRole('option', { name: 'Custom model…', exact: true }).click();
  await page.getByLabel('Custom model ID').fill('custom-model');
  await page.getByText('Advanced settings', { exact: true }).click();
  const installation = page.getByRole('button', { name: 'Installation', exact: true });
  await installation.click();
  await expect(page.locator('dialog [role="listbox"]')).toBeVisible();
  await page.getByRole('option', { name: 'PATH · codex', exact: true }).click();
  await page.getByRole('button', { name: 'Back to overview', exact: true }).click();
  await page.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Settings saved.', { exact: true })).toHaveCount(0);
  expect(saved[0].language).toBe('zh-CN');
  expect(saved[0].profiles[0]).toMatchObject({ agent: 'claude', model: 'custom-model', command: 'codex' });
  expect(saved[0].defaultProfileId).toBeUndefined();
});


test('configuration cards resolve local models and move the default tag beside the name immediately', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 900, height: 960 });
  const saved = await openSettings(page, { revision: 0, profiles: [
    { id: 'one', name: 'Codex1', agent: 'codex', version: 1, configPath: '/config/one' },
    { id: 'two', name: 'Codex2', agent: 'codex', version: 1, configPath: '/config/two' },
    { id: 'explicit', name: 'Custom config', agent: 'codex', version: 1, model: 'custom-model' },
  ], defaultProfileId: 'one' });
  const row = (name: string) => page.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Edit ' + name, exact: true }) });
  await expect(row('Codex1')).toContainText('gpt-6.1-sol');
  await expect(row('Codex2')).toContainText('gpt-6-sol');
  await expect(row('Custom config')).toContainText('custom-model');
  await expect(row('Codex1').getByText('Default', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'User default', exact: true })).toHaveText('Codex1 · Codex · gpt-6.1-sol▼');
  const name = await row('Codex1').getByText('Codex1', { exact: true }).boundingBox();
  const tag = await row('Codex1').getByText('Default', { exact: true }).boundingBox();
  expect(tag!.x).toBeGreaterThan(name!.x + name!.width);
  expect(Math.abs((tag!.y + tag!.height / 2) - (name!.y + name!.height / 2))).toBeLessThan(3);
  const selectDefault = async (label: string) => {
    await page.getByRole('button', { name: 'User default', exact: true }).click();
    await expect(page.getByRole('option').filter({ hasText: 'Local current model' })).toHaveCount(0);
    await page.getByRole('option', { name: label, exact: true }).click();
  };
  await selectDefault('Codex2 · Codex · gpt-6-sol');
  await expect(row('Codex2').getByText('Default', { exact: true })).toBeVisible();
  await expect(row('Codex1').getByText('Default', { exact: true })).toHaveCount(0);
  expect(saved).toHaveLength(0);
  await selectDefault('No default');
  await expect(page.getByText('Default', { exact: true })).toHaveCount(0);
  await selectDefault('Custom config · Codex · custom-model');
  await expect(row('Custom config').getByText('Default', { exact: true })).toBeVisible();
  expect(saved).toHaveLength(0);
  await page.screenshot({ path: testInfo.outputPath('resolved-models-live-default.png') });
  await page.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Settings saved.', { exact: true })).toHaveCount(0);
  expect(saved[0].defaultProfileId).toBe('explicit');
  expect(saved[0].profiles[0].model).toBeUndefined();
});


test('save failure keeps the dialog open with the draft, and retry closes it after success', async ({ page }) => {
  const saved = await openSettings(page);
  await page.route('**/api/agents/settings', async (route) => {
    if (route.request().method() === 'PUT') await route.fulfill({ status: 503, json: { error: 'Saving is temporarily unavailable.' } });
    else await route.fallback();
  });
  await page.getByRole('button', { name: 'User default', exact: true }).click();
  await page.getByRole('option', { name: 'No default', exact: true }).click();
  await page.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('Saving is temporarily unavailable.');
  await expect(page.getByRole('button', { name: 'User default', exact: true })).toHaveText('No default▼');
  expect(saved).toHaveLength(0);
  await page.unroute('**/api/agents/settings');
  await page.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(saved).toHaveLength(1);
  expect(saved[0].defaultProfileId).toBeUndefined();
});
