import { test, expect, type Page, type WebSocketRoute } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, extname } from 'node:path';
let server: Server;
let url: string;
const stages = ['spec', 'requirements', 'design', 'develop', 'test', 'build', 'deploy', 'ops'];
const baseline = (stageId = 'spec', content = '# Original {{title}}\n') => ({ remoteId: 'local', stageId, content, source: 'blueprint-default', metadata: null, path: 'prompt-templates/' + stageId + '.md', commit: null, digest: 'a'.repeat(64), templateDigest: 'a'.repeat(64), expectedBlobs: { template: null, metadata: null } });
test.beforeAll(async () => {
  const root = fileURLToPath(new URL('../dashboard_frontend/dist/', import.meta.url));
  server = createServer(async (request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    const path = pathname.startsWith('/assets/') ? join(root, pathname) : join(root, 'index.html');
    try {
      const content = await readFile(path);
      response.setHeader('content-type', extname(path) === '.js' ? 'text/javascript' : extname(path) === '.css' ? 'text/css' : 'text/html');
      response.end(content);
    } catch { response.writeHead(404); response.end(); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
});
test.afterAll(async () => { if (server) await new Promise<void>(resolve => server.close(() => resolve())); });
async function fixture(page: Page, onSocket?: (socket: WebSocketRoute) => void) {
  await page.routeWebSocket('**/ws', socket => onSocket?.(socket));
  const writes: Array<{ method: string; path: string; body: any }> = [];
  let templates = stages.map(stage => baseline(stage));
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path.endsWith('/templates')) return route.fulfill({ json: templates });
    if (path.includes('/templates/')) {
      const body = request.postDataJSON(); writes.push({ method: request.method(), path, body });
      const stageId = path.split('/templates/')[1].split('/')[0];
      const value = { ...baseline(stageId, body.content ?? '# Original {{title}}\n'), source: path.endsWith('/reset') ? 'blueprint-default' : 'repo-curated' };
      templates = templates.map(item => item.stageId === stageId ? value : item);
      return route.fulfill({ json: { template: value, requestId: body.requestId, publication: { status: 'applied', commit: 'b'.repeat(40), requestId: body.requestId } } });
    }
    if (path === '/api/workspace/centers') return route.fulfill({ json: [{ remoteId: 'team', name: 'Team workspace', rootDir: 'team' }] });
    if (path === '/api/workspace/runner') return route.fulfill({ json: { available: false } });
    if (path === '/api/agents/settings') return route.fulfill({ json: { revision: 0, profiles: [], defaultProfileId: null } });
    return route.fulfill({ json: [] });
  });
  await page.goto(url + '/prompts?stage=spec');
  return writes;
}
test('raw editing, literal preview and explicit review save only the selected stage', async ({ page }) => {
  const writes = await fixture(page);
  await page.getByRole('button', { name: 'Edit template', exact: true }).click();
  const editor = page.getByLabel('Template Markdown', { exact: true });
  await expect(editor).toBeFocused(); await expect(editor).toHaveValue('# Original {{title}}\n');
  await editor.fill('# Team {{title}}\n\n**Keep approvals**\n');
  await editor.press('ControlOrMeta+End'); await page.getByRole('button', { name: 'Insert ticketId', exact: true }).click(); await expect(editor).toHaveValue(/\{\{ticketId\}\}/);
  await page.getByRole('button', { name: 'Preview', exact: true }).click(); await expect(page.getByRole('region', { name: 'Template preview' })).toContainText('{{title}}');
  expect(writes).toHaveLength(0);
  await page.getByRole('button', { name: 'Review changes', exact: true }).click();
  const review = page.getByRole('dialog', { name: 'Review template changes' });
  await expect(review).toContainText('prompt-templates/spec.md'); await expect(review).toContainText('Shared');
  await review.getByText('View full before and after', { exact: true }).click();
  await expect(review.getByRole('region', { name: 'Before' })).toContainText('Original'); await expect(review.getByRole('region', { name: 'After' })).toContainText('Keep approvals'); expect(writes).toHaveLength(0);
  await review.getByRole('button', { name: 'Save template locally', exact: true }).click(); await expect(review).toHaveCount(0); expect(writes).toHaveLength(1);
  expect(writes[0].method).toBe('PUT'); expect(writes[0].body.expectedBlobs).toEqual({ template: null, metadata: null });
  await page.reload(); await expect(page.getByRole('region', { name: 'SPEC prompt', exact: true })).toContainText('Keep approvals');
});
test('review buttons inherit Workspace styling and remain visible on narrow screens', async ({ page }) => {
  await fixture(page); await page.getByRole('button', { name: 'Edit template', exact: true }).click();
  await page.getByLabel('Template Markdown').fill('# Updated {{title}}');
  await page.getByRole('button', { name: 'Review changes', exact: true }).click();
  const review = page.getByRole('dialog', { name: 'Review template changes' });
  const save = review.getByRole('button', { name: 'Save template locally', exact: true });
  const style = await save.evaluate(element => { const s = getComputedStyle(element); return { color: s.color, padding: parseFloat(s.paddingTop), radius: parseFloat(s.borderRadius) }; });
  expect(style.color).toBe('rgb(255, 255, 255)'); expect(style.padding).toBeGreaterThanOrEqual(8); expect(style.radius).toBeGreaterThanOrEqual(8);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(save).toBeInViewport(); await expect(review.getByRole('button', { name: 'Back to editing', exact: true })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
test('review highlights changed lines and expands unchanged context without publishing', async ({ page }, info) => {
  const writes = await fixture(page);
  const old = Array.from({ length: 60 }, (_, i) => 'Rule ' + (i + 1)).join('\n');
  await page.route('**/centers/local/templates', route => route.fulfill({ json: stages.map(stage => baseline(stage, old)) }));
  await page.reload(); await page.getByRole('button', { name: 'Edit template', exact: true }).click();
  await page.getByLabel('Template Markdown').fill(old.replace('Rule 30', 'Updated rule 30'));
  await page.getByRole('button', { name: 'Review changes', exact: true }).click();
  const changes = page.getByRole('region', { name: 'Template changes', exact: true });
  await expect(changes.locator('[data-change=removed]')).toContainText('Rule 30');
  await expect(changes.locator('[data-change=added]')).toContainText('Updated rule 30');
  await expect(changes).toContainText('1 added'); await expect(changes).toContainText('1 removed');
  await expect(changes.locator('[data-change=context]')).toHaveCount(6);
  await changes.getByRole('button', { name: /Show .* unchanged lines/ }).first().click();
  await expect(changes.locator('[data-change=context]')).not.toHaveCount(6);
  await page.getByText('View full before and after', { exact: true }).click();
  await expect(page.getByRole('region', { name: 'Before', exact: true })).toContainText(old);
  await expect(page.getByRole('region', { name: 'After', exact: true })).toContainText('Updated rule 30');
  await page.getByText('View full before and after', { exact: true }).click();
  await changes.getByRole('button', { name: /Hide .* unchanged lines/ }).click();
  await page.locator('.ws-template-review-body').evaluate(element => { element.scrollTop = 0; });
  await page.screenshot({ path: info.outputPath('template-review-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('button', { name: 'Save template locally', exact: true })).toBeInViewport();
  await page.screenshot({ path: info.outputPath('template-review-mobile.png') });
  expect(writes).toHaveLength(0);
});
test('dirty stage, workspace, route and browser back navigation require explicit discard', async ({ page }) => {
  await fixture(page); await page.getByRole('link', { name: 'Specifications', exact: true }).click(); await page.getByRole('link', { name: 'Prompts', exact: true }).click(); await page.locator('.ws-prompt-toggle').first().click();
  await page.getByRole('button', { name: 'Edit template', exact: true }).click(); await page.getByLabel('Template Markdown').fill('Unsaved text');
  expect(await page.evaluate(() => { const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; })).toBe(true);
  page.on('dialog', dialog => dialog.dismiss());
  await page.locator('.ws-prompt-toggle').nth(1).click(); await expect(page.getByLabel('Template Markdown')).toHaveValue('Unsaved text');
  await page.getByRole('button', { name: 'Workspace', exact: true }).click(); await page.getByRole('option', { name: 'Team workspace', exact: true }).click(); await expect(page).not.toHaveURL(/remoteId=team/);
  await page.getByRole('link', { name: 'Specifications', exact: true }).click(); await expect(page).toHaveURL(/prompts/);
  const traversalPrompt = page.waitForEvent('dialog'); await page.evaluate(() => history.back()); await traversalPrompt; await expect(page.getByLabel('Template Markdown')).toHaveValue('Unsaved text');
  page.removeAllListeners('dialog'); page.on('dialog', dialog => dialog.accept());
  await page.getByRole('link', { name: 'Specifications', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Specifications', exact: true })).toBeVisible();
});
test('conflict reload preserves edits and requires another review with the latest baseline', async ({ page }) => {
  const writes = await fixture(page);
  await page.getByRole('button', { name: 'Edit template', exact: true }).click(); await page.getByLabel('Template Markdown').fill('# My unsaved changes');
  await page.route('**/templates/spec', route => route.fulfill({ status: 409, json: { error: 'Template changed' } }));
  await page.getByRole('button', { name: 'Review changes', exact: true }).click(); await page.getByRole('button', { name: 'Save template locally', exact: true }).click(); await expect(page.getByRole('alert')).toContainText('Template changed');
  await page.route('**/centers/local/templates', route => route.fulfill({ json: stages.map(stage => ({ ...baseline(stage, '# Latest baseline'), templateDigest: 'c'.repeat(64) })) }));
  await page.getByRole('button', { name: 'Reload latest baseline', exact: true }).click(); await expect(page.getByLabel('Template Markdown')).toHaveValue('# My unsaved changes'); await page.unroute('**/templates/spec');
  await page.getByRole('button', { name: 'Review changes', exact: true }).click(); await page.getByText('View full before and after', { exact: true }).click(); await expect(page.getByRole('region', { name: 'Before' })).toContainText('Latest baseline');
  await page.getByRole('button', { name: 'Save template locally', exact: true }).click(); await expect(page.getByRole('dialog')).toHaveCount(0); expect(writes[0].body.templateDigest).toBe('c'.repeat(64));
});
test('failed publication retries only the frozen request', async ({ page }) => {
  const writes = await fixture(page);
  await page.getByRole('button', { name: 'Edit template', exact: true }).click(); await page.getByLabel('Template Markdown').fill('# Frozen bytes');
  let frozenId = '';
  await page.route('**/templates/spec', async route => { frozenId = route.request().postDataJSON().requestId; await route.fulfill({ status: 503, json: { error: 'Push failed', requestId: frozenId, publication: { status: 'committed', commit: 'd'.repeat(40), requestId: frozenId } } }); });
  await page.getByRole('button', { name: 'Review changes', exact: true }).click(); await page.getByRole('button', { name: 'Save template locally', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Push failed'); await expect(page.getByRole('button', { name: 'Save template locally', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Retry publication', exact: true }).click(); await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(writes).toHaveLength(1); expect(writes[0].path).toMatch(/\/retry$/); expect(writes[0].body).toEqual({ requestId: frozenId });
});
test('unknown variables and whitespace prevent review, escaped literals work on narrow screens', async ({ page }) => {
  await fixture(page); await page.setViewportSize({ width: 390, height: 900 }); await page.getByRole('button', { name: 'Edit template', exact: true }).click();
  const editor = page.getByLabel('Template Markdown'); await editor.fill('   '); await expect(page.getByRole('button', { name: 'Review changes', exact: true })).toBeDisabled();
  await editor.fill('{{unknown}}'); await expect(page.getByRole('alert')).toContainText('unknown'); await expect(page.getByRole('button', { name: 'Review changes', exact: true })).toBeDisabled();
  await editor.fill('Literal \\{{unknown}}'); await expect(page.getByRole('button', { name: 'Review changes', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Review changes', exact: true }).click(); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press('Escape'); await expect(editor).toHaveValue('Literal \\{{unknown}}');
});
test('remote publication and reset both require review and target the selected workspace', async ({ page }) => {
  const writes = await fixture(page);
  await page.getByRole('button', { name: 'Workspace', exact: true }).click(); await page.getByRole('option', { name: 'Team workspace', exact: true }).click();
  await page.locator('.ws-prompt-toggle').first().click(); await page.getByRole('button', { name: 'Edit template', exact: true }).click(); await page.getByLabel('Template Markdown').fill('# Team template');
  await page.getByRole('button', { name: 'Review changes', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Team workspace'); await expect(page.getByRole('dialog')).toContainText('Commit and push');
  await page.getByRole('button', { name: 'Publish template', exact: true }).click(); await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(writes[0].path).toBe('/api/workspace/centers/team/templates/spec');
  await page.getByRole('button', { name: 'Reset to default', exact: true }).click(); await expect(page.getByRole('dialog')).toContainText('Markdown template and metadata');
  expect(writes).toHaveLength(1); await page.getByRole('button', { name: 'Publish template', exact: true }).click(); await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(writes[1].path).toBe('/api/workspace/centers/team/templates/spec/reset'); expect(writes[1].body).not.toHaveProperty('content');
  await expect(page.getByRole('button', { name: 'Reset to default', exact: true })).toBeDisabled();
});
test('reloaded pending receipt retry does not send or replace newer editor text', async ({ page }) => {
  const writes = await fixture(page);
  await page.route('**/centers/local/templates', route => route.fulfill({ json: stages.map(stage => stage === 'spec' ? { ...baseline(stage), pendingRequestId: 'frozen-id', publication: { status: 'published', commit: 'e'.repeat(40), requestId: 'frozen-id' } } : baseline(stage)) }));
  await page.reload(); await expect(page.getByRole('button', { name: 'Retry publication', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Edit template', exact: true }).click(); await page.getByLabel('Template Markdown').fill('# New unsaved text');
  await page.getByRole('button', { name: 'Retry publication', exact: true }).click();
  await expect(page.getByLabel('Template Markdown')).toHaveValue('# New unsaved text'); expect(writes[0].body).toEqual({ requestId: 'frozen-id' });
  await expect(page.getByRole('button', { name: 'Review changes', exact: true })).toBeEnabled();
});
test('publication in progress prevents duplicate requests and cancellation', async ({ page }) => {
  await fixture(page);
  await page.getByRole('button', { name: 'Edit template', exact: true }).click(); await page.getByLabel('Template Markdown').fill('# Wait for publication');
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let sends = 0;
  await page.route('**/templates/spec', async route => { sends++; await held; const requestId = route.request().postDataJSON().requestId; await route.fulfill({ json: { template: baseline('spec', '# Wait for publication'), requestId, publication: { status: 'applied', commit: null, requestId } } }); });
  await page.getByRole('button', { name: 'Review changes', exact: true }).click(); await page.getByRole('button', { name: 'Save template locally', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Publishing…', exact: true })).toBeDisabled(); await expect(page.getByRole('button', { name: 'Close dialog', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape'); await expect(page.getByRole('dialog')).toBeVisible(); expect(sends).toBe(1);
  release(); await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('workspace refresh keeps the draft and reveals a newer baseline for re-review', async ({ page }) => {
  let socket: WebSocketRoute | undefined;
  await fixture(page, value => { socket = value; });
  await page.getByRole('button', { name: 'Edit template', exact: true }).click(); await page.getByLabel('Template Markdown').fill('# My draft');
  await page.route('**/centers/local/templates', route => route.fulfill({ json: stages.map(stage => ({ ...baseline(stage, '# Refreshed baseline'), templateDigest: 'f'.repeat(64) })) }));
  await expect.poll(() => !!socket).toBe(true); socket!.send(JSON.stringify({ type: 'workspace.updated' }));
  await expect(page.getByRole('status')).toContainText('changed while you were editing'); await expect(page.getByLabel('Template Markdown')).toHaveValue('# My draft');
  await page.getByRole('button', { name: 'Reload latest baseline', exact: true }).click(); await page.getByRole('button', { name: 'Review changes', exact: true }).click();
  await page.getByText('View full before and after', { exact: true }).click();
  await expect(page.getByRole('region', { name: 'Before' })).toContainText('Refreshed baseline'); await expect(page.getByRole('region', { name: 'After' })).toContainText('My draft');
});
test('missing receipt after a lost request reconciles the baseline and requires fresh review', async ({ page }) => {
  const writes = await fixture(page);
  await page.getByRole('button', { name: 'Edit template', exact: true }).click(); await page.getByLabel('Template Markdown').fill('# Retained after network error');
  await page.route('**/templates/spec', route => route.abort('failed'));
  await page.getByRole('button', { name: 'Review changes', exact: true }).click(); await page.getByRole('button', { name: 'Save template locally', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Retry publication', exact: true })).toBeVisible();
  await page.route('**/templates/spec/retry', route => route.fulfill({ status: 404, json: { error: 'Template request not found' } }));
  await page.getByRole('button', { name: 'Retry publication', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0); await expect(page.getByLabel('Template Markdown')).toHaveValue('# Retained after network error');
  await expect(page.getByRole('button', { name: 'Retry publication', exact: true })).toHaveCount(0); await expect(page.getByRole('button', { name: 'Review changes', exact: true })).toBeEnabled(); expect(writes).toHaveLength(0);
  await page.unroute('**/templates/spec'); await page.getByRole('button', { name: 'Review changes', exact: true }).click(); expect(writes).toHaveLength(0);
  await page.getByRole('button', { name: 'Save template locally', exact: true }).click(); await expect(page.getByRole('dialog')).toHaveCount(0); expect(writes).toHaveLength(1);
});
