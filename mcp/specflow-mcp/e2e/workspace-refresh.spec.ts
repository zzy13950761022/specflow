import { test, expect } from '@playwright/test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

let home: string, source: string, remote: string, url: string;
let app: any, server: any;
const oldHome = process.env.SPECFLOW_HOME;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

test.beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'sf-refresh-browser-')); process.env.SPECFLOW_HOME = home;
  source = join(home, 'workspace-source'); remote = join(home, 'workspace.git');
  await mkdir(source); git(source, 'init', '-b', 'main');
  git(source, 'config', 'user.name', 'Fixture'); git(source, 'config', 'user.email', 'fixture@example.com');
  git(source, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(source, 'coding-repositories.json'), JSON.stringify({ schemaVersion: 1, repositories: [] }));
  git(source, 'add', '.'); git(source, 'commit', '-m', 'Initial'); git(home, 'clone', '--bare', source, remote);
  const { AppCore } = await import('../dist/core/app-core.js');
  const { startDashboard } = await import('../dist/dashboard/server.js');
  app = new AppCore(); await app.workspace.initialize();
  await app.workspace.addCenter({ remoteId: 'fixture', name: 'Fixture workspace', url: remote, branch: 'main', rootDir: '/' });
  await app.workspace.createSpec({ ticketId: 'LOCAL-REFRESH', title: 'Cached local specification' });
  const started = await startDashboard(app, { port: 0, runnerEnabled: false }); server = started.fastify;
  url = 'http://127.0.0.1:' + server.server.address().port;
});
test.afterEach(async ({ page }) => {
  await page.close();
  await app?.workspace.stop();
  // The failed-refresh fixture can retain disconnected HTTP requests. All
  // business assertions are complete; release those test connections before
  // asking Fastify to drain the disposable server.
  server?.server.closeAllConnections();
  await server?.close();
  if (oldHome === undefined) delete process.env.SPECFLOW_HOME; else process.env.SPECFLOW_HOME = oldHome;
  await rm(home, { recursive: true, force: true });
});

async function publishSpec() {
  const { WorkspaceStore } = await import('../dist/workspace/store.js');
  await new WorkspaceStore(source).createSpec({ ticketId: 'REMOTE-REFRESH', title: 'New remote specification' });
  git(source, 'add', '.'); git(source, 'commit', '-m', 'Publish new spec'); git(source, 'push', remote, 'main');
}

test('Refresh syncs remote specs and disables duplicate clicks while keeping the list visible', async ({ page }, info) => {
  await publishSpec();
  await page.goto(url);
  await expect(page.getByRole('heading', { name: 'Cached local specification' })).toBeVisible();
  const refresh = page.getByRole('button', { name: 'Refresh', exact: true });
  await expect(refresh).toBeVisible({ timeout: 2000 });
  const refreshBox = (await refresh.boundingBox())!;
  const createBox = (await page.getByRole('button', { name: 'Create specification' }).boundingBox())!;
  expect(refreshBox.x + refreshBox.width).toBeLessThan(createBox.x);
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  await page.route('**/api/workspace/centers/sync-specs', async route => { requests++; await held; await route.continue(); });
  try {
    await refresh.click();
    await expect(page.getByRole('button', { name: 'Refreshing…', exact: true })).toBeDisabled();
    await expect(page.getByRole('heading', { name: 'Cached local specification' })).toBeVisible();
    expect(requests).toBe(1);
  } finally { release(); }
  await expect(page.getByRole('heading', { name: 'New remote specification' })).toBeVisible();
  await expect(refresh).toBeEnabled();
  await page.screenshot({ path: info.outputPath('refresh-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(refresh).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create specification' })).toBeVisible();
  await page.screenshot({ path: info.outputPath('refresh-mobile.png'), fullPage: true });
});

test('Refresh reports a failed Workspace, keeps available specs and clears the error on retry', async ({ page }) => {
  await publishSpec();
  await app.workspace.config.addCenter({ remoteId: 'unavailable', name: 'Unavailable workspace', url: join(home, 'missing.git'), branch: 'main', rootDir: '/' });
  await page.goto(url);
  const refresh = page.getByRole('button', { name: 'Refresh', exact: true });
  await refresh.click();
  await expect(page.getByRole('alert')).toContainText('Unavailable workspace');
  await expect(page.getByRole('heading', { name: 'Cached local specification' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'New remote specification' })).toBeVisible();
  await expect(refresh).toBeEnabled();
  const reread = page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/workspace/specs');
  app.workspace.notify(); await reread;
  await expect(page.getByRole('alert')).toContainText('Unavailable workspace');
  await app.workspace.removeCenter('unavailable');
  await refresh.click(); await expect(refresh).toBeEnabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
});
