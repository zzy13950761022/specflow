import { test, expect } from '@playwright/test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

let home: string; let app: any; let server: any; let url: string; let bare: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

test.beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'sf-prompt-browser-')); process.env.SPECFLOW_HOME = home;
  const { AppCore } = await import('../dist/core/app-core.js');
  const { startDashboard } = await import('../dist/dashboard/server.js');
  app = new AppCore(); await app.workspace.initialize();
  const author = join(home, 'author'); bare = join(home, 'center.git');
  await mkdir(author); git(author, 'init', '-b', 'main');
  await writeFile(join(author, 'README.md'), 'Disposable template center'); git(author, 'add', '.');
  git(author, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Initial');
  git(home, 'clone', '--bare', author, bare);
  await app.workspace.addCenter({ remoteId: 'template-team', name: 'Template team', url: bare, branch: 'main', rootDir: 'team' });
  const running = await startDashboard(app, { port: 0, runnerEnabled: false }); server = running.fastify;
  url = 'http://127.0.0.1:' + server.server.address().port;
});
test.afterAll(async () => { await app?.workspace.stop(); await server?.close(); delete process.env.SPECFLOW_HOME; await rm(home, { recursive: true, force: true }); });

test('saves a local template through the real Dashboard API and reads it after reload', async ({ page }, info) => {
  await page.goto(url + '/prompts?stage=spec');
  await page.getByRole('button', { name: 'Edit template', exact: true }).click();
  const content = '# Local template {{ticketId}}\n\nKeep the human approval gates.';
  await page.getByLabel('Template Markdown', { exact: true }).fill(content);
  await page.screenshot({ path: info.outputPath('template-editor-desktop.png') });
  await page.getByRole('button', { name: 'Review changes', exact: true }).click();
  await page.getByRole('button', { name: 'Save template locally', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Review template changes' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('region', { name: 'SPEC prompt', exact: true }).locator('pre')).toHaveText(content);
  const template = (await app.workspace.templates('local')).find((item: any) => item.stageId === 'spec');
  expect(template.source).toBe('repo-curated');
  expect(await readFile(join(app.workspace.config.centerCheckout('local'), template.path), 'utf8')).toBe(content);
  expect((await app.workspace.templates('template-team')).find((item: any) => item.stageId === 'spec').source).toBe('blueprint-default');
});

test('publishes a remote Workspace template and resets both Git files through reviewed actions', async ({ page }, info) => {
  await page.goto(url + '/prompts?remoteId=template-team&stage=design');
  await page.getByRole('button', { name: 'Edit template', exact: true }).click();
  await page.getByLabel('Template Markdown', { exact: true }).fill('# Team design {{title}}');
  await page.setViewportSize({ width: 390, height: 900 });
  await page.screenshot({ path: info.outputPath('template-editor-mobile.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('button', { name: 'Review changes', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Review template changes' })).toContainText('Template team');
  await page.getByRole('button', { name: 'Publish template', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(git(bare, 'show', 'main:team/prompt-templates/design.md')).toBe('# Team design {{title}}');
  expect(JSON.parse(git(bare, 'show', 'main:team/prompt-templates/design.meta.json')).curated).toBe(true);
  await page.getByRole('button', { name: 'Reset to default', exact: true }).click();
  await page.getByRole('button', { name: 'Publish template', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(git(bare, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('team/prompt-templates/design');
  expect((await app.workspace.templates('template-team')).find((item: any) => item.stageId === 'design').source).toBe('blueprint-default');
});
