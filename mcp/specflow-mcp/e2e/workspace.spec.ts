import { test, expect } from '@playwright/test';
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath, chmod, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { WorkspaceTurn } from '../src/workspace/application';
import type { Locator } from '@playwright/test';

async function selectForComment(element: Locator) {
  // A rendered artifact can remain visible while its review controls refresh.
  await expect.poll(() => element.evaluate(node => !!node.closest('.ws-annotatable')?.querySelector('.ws-comment-hint'))).toBe(true);
  await element.evaluate(node => {
    const range = document.createRange(); range.selectNodeContents(node);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
}

let home: string;
let app: any;
let server: any;
let url: string;
let bare: string;
let backendPath: string;
let frontendPath: string;
let backendId: string;
let frontendId: string;
const documentSearchQueries: string[][] = [];
const turns: Array<{ cwd: string; stage: string; phase: string }> = [];
const jiraCommentsWritten: Array<{ key: string; comment: string }> = [];
const jiraStatuses = new Map<string, string>();
const jiraTransitionsWritten: Array<{ key: string; destination: string }> = [];
let jiraNextFailure: 'auth_required' | 'uncertain' | undefined;
const originalDocumentsMcpServer = process.env.SPECFLOW_DOCUMENTS_MCP_SERVER;
const originalDocumentsAllowedOrigins = process.env.SPECFLOW_DOCUMENTS_ALLOWED_ORIGINS;
let heldExecution: { specId: string; wait: Promise<void>; turn?: WorkspaceTurn; failure?: string } | undefined;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
async function seed(name: string) {
  const source = join(home, name + '-seed'); const remote = join(home, name + '.git');
  await mkdir(source); git(source, 'init', '-b', 'main');
  await writeFile(join(source, 'README.md'), '# ' + name);
  git(source, 'add', 'README.md'); git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'Initial');
  git(home, 'clone', '--bare', source, remote);
  const development = join(home, name + '-development'); git(home, 'clone', remote, development); git(development, 'checkout', '-b', 'feature/coupon');
  return { source, remote, development };
}

test.beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'specflow-workspace-browser-')); process.env.SPECFLOW_HOME = home;
  process.env.SPECFLOW_DOCUMENTS_MCP_SERVER = 'fixture-docs';
  process.env.SPECFLOW_DOCUMENTS_ALLOWED_ORIGINS = 'https://docs.example.test';
  const backend = await seed('coupon-api'); const frontend = await seed('storefront');
  backendPath = await realpath(backend.development); frontendPath = await realpath(frontend.development);
  const center = await seed('spec-center'); bare = center.remote;
  await mkdir(join(center.source, 'team', 'prompt-templates'), { recursive: true });
  await writeFile(join(center.source, 'team', 'coding-repositories.json'), JSON.stringify({ schemaVersion: 1, repositories: [{ name: 'coupon-api', url: backend.remote }, { name: 'storefront', url: frontend.remote }] }));
  await writeFile(join(center.source, 'team', 'prompt-templates', 'spec.md'), '# Coupon business specification preset');
  git(center.source, 'add', 'team'); git(center.source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'Presets'); git(center.source, 'push', bare, 'main');
  const { AppCore } = await import('../dist/core/app-core.js');
  const { WorkspaceApplication } = await import('../dist/workspace/application.js');
  const { startDashboard } = await import('../dist/dashboard/server.js');
  const { JiraWritebackError } = await import('../dist/integrations/jira.js');
  app = new AppCore();
  await app.agentSettings.save({ revision: 0, defaultProfileId: 'fixture', profiles: [{ id: 'fixture', name: 'Browser fixture', agent: 'codex', command: process.execPath }] });
  // Only this disposable test application replaces the native executor.
  const { BusinessContextService } = await import('../dist/business-context/service.js');
  const { parseDocumentSource } = await import('../dist/business-context/source.js');
  const exampleDocuments = [
    parseDocumentSource('Example API Guide', 'https://docs.example.test/guides/api', 'browser-example-api', ['https://docs.example.test'], 'fixture', 'v1'),
    parseDocumentSource('Example Lifecycle Guide', 'https://docs.example.test/guides/lifecycle', 'browser-example-lifecycle', ['https://docs.example.test'], 'fixture', 'v1'),
  ] as Array<ReturnType<typeof parseDocumentSource> & { documentId: string }>;
  const businessContext = new BusinessContextService({ createRun: () => ({
    search: async (concepts: string[]) => { documentSearchQueries.push(concepts); return exampleDocuments.map((source, index) => ({ source, queryIndex: 0, rank: index + 1 })); },
    fetch: async (entries: Array<{ source: (typeof exampleDocuments)[number] }>) => entries.map(({ source }) => {
      const markdown = '# ' + source.title + '\n\nOfficial browser fixture content.';
      return { source, markdown, contentHash: createHash('sha256').update(markdown).digest('hex'), contentLength: markdown.length,
        verifiedAt: '2026-12-01T01:00:00.000Z' };
    }),
  }) }, {
    selectConcepts: async () => ({ sessionId: 'browser-selector', selection: { concepts: [{ text: 'plugin service lifecycle', reason: 'Official constraints' }], noMaterialReason: null } }),
    selectDynamicDocuments: async (input: { stageId: string }, catalog: Array<{ source: (typeof exampleDocuments)[number] }>) => {
      const desiredDocumentId = input.stageId === 'requirements' ? 'browser-example-lifecycle' : 'browser-example-api';
      const selected = catalog.find(entry => entry.source.documentId === desiredDocumentId);
      if (!selected) throw new Error('Expected documentation fixture is missing from the ranked catalog.');
      return { sessionId: 'browser-selector', selection: { documents: [{ documentId: selected.source.documentId, reason: 'Stage material', focus: [] }], noMaterialReason: null } };
    },
    selectDynamicFragments: async (_input: unknown, index: any[], links: any[]) => ({ sessionId: 'browser-selector', selection: {
      fragments: index.map(item => ({ sourceId: item.source.source.sourceId, fragmentId: item.fragments.at(-1).fragmentId, reason: 'Official constraint' })),
      links: links.map(item => ({ sourceId: item.source.sourceId, reason: 'Approved material' })), noMaterialReason: null,
    } }),
  } as any);
  Object.defineProperty(app, 'workspace', { value: new WorkspaceApplication({ businessContext, agentSettings: app.agentSettings, events: app.events, jiraClient: {
    writebackIdentity: async () => ({ profileId: 'fixture', instanceId: 'https://jira.example.test', connectionId: 'a'.repeat(64) }),
    issue: async (key: string) => ({ key }),
    issueStatus: async (key: string) => ({ name: jiraStatuses.get(key) ?? 'Open' }),
    statusWorkflow: async (key: string) => ({ status: { name: jiraStatuses.get(key) ?? 'Open' }, transitions: ['In Progress', 'In Review', 'Resolved'].map((name, i) => ({ id: String(i + 1), name, requiresFields: false })) }),
    transitionStatus: async (key: string, destination: string, _from: string, _identity: unknown, beforeSend?: () => Promise<void>) => { await beforeSend?.(); jiraTransitionsWritten.push({ key, destination }); jiraStatuses.set(key, destination); return { name: destination }; },
    addApprovalComment: async (key: string, comment: string) => {
      jiraCommentsWritten.push({ key, comment });
      const failure = jiraNextFailure; jiraNextFailure = undefined;
      if (failure) throw new JiraWritebackError(failure, failure === 'uncertain' ? 'Comment result is unknown.' : 'Sign in to Jira.');
      return { commentId: String(10000 + jiraCommentsWritten.length) };
    },
  }, executor: {
    progressSupported: true,
    available: async () => true,
    execute: async (turn: WorkspaceTurn) => {
      turns.push({ cwd: turn.cwd, stage: turn.stageId, phase: turn.phase });
      if (heldExecution?.specId === turn.target.specId) {
        const held = heldExecution; held.turn = turn; await held.wait;
        if (held.failure) throw new Error(held.failure);
      }
      if (turn.target.specId.startsWith('ANNOTATE-LIST--')) return { content: '# Open questions\n\n- First question with **shared context** and a follow-up.\n- Second question with **service ownership** and a decision.\n- Third question stays unchanged.\n' };
      if (turn.target.specId.startsWith('HISTORY-COMMENTS--')) return {
        content: '# Draft\n\n## 6.2\n' + (turn.authority.revision === 0 ? 'Unrelated BO description.' : 'Only the relevant API contract remains.'),
        commentResults: turn.reviewComments?.map(item => ({ commentId: item.id, result: item.type === 'inline' ? '已在 6.2 中移除该 BO 的描述。' : '已保留 API 契约。' })),
      };
      if (turn.phase === 'implementation') return { summary: 'Implemented coupon validation', files: [{ path: 'coupon.ts', content: 'export const validateCoupon = () => true;\n' }] };
      return { content: '# Coupon validation\n\nValidate the coupon before checkout and preserve the shared response contract.\n\n## Acceptance criteria\n\nAC-1: Given a valid coupon, when the shopper applies it, then Return the discount amount.\n\n## Interface / BO contracts\n\nPOST /coupons/validate: code, cartId; response: valid, discountAmount, currency.\n\n' + 'Validate the coupon before checkout and preserve the shared response contract.\n\n'.repeat(65), acceptanceCriteria: [{ id: 'AC-1', given: 'A valid coupon', when: 'The shopper applies it', then: 'Return the discount amount' }], subtasks: [{ id: 'coupon-task', description: 'Implement coupon validation', requirementRef: 'AC-1', files: ['coupon.ts'], prompt: 'Implement the approved coupon contract.' }] };
    },
  } }) });
  await app.workspace.initialize(); await app.workspace.addCenter({ name: 'Coupon center', url: bare, branch: 'main', rootDir: 'team', remoteId: 'coupon-center' });
  const repositories = await app.workspace.repositories(); backendId = repositories.find((repo: any) => repo.name === 'coupon-api').repoId; frontendId = repositories.find((repo: any) => repo.name === 'storefront').repoId;
  await app.workspace.createSpec({ ticketId: 'LOCAL-1', title: 'Local draft' });
  const result = await startDashboard(app, { port: 0, runnerEnabled: true }); server = result.fastify; url = 'http://127.0.0.1:' + server.server.address().port;
});
test.afterAll(async () => {
  await app?.workspace.stop(); await server?.close(); delete process.env.SPECFLOW_HOME;
  if (originalDocumentsMcpServer === undefined) delete process.env.SPECFLOW_DOCUMENTS_MCP_SERVER;
  else process.env.SPECFLOW_DOCUMENTS_MCP_SERVER = originalDocumentsMcpServer;
  if (originalDocumentsAllowedOrigins === undefined) delete process.env.SPECFLOW_DOCUMENTS_ALLOWED_ORIGINS;
  else process.env.SPECFLOW_DOCUMENTS_ALLOWED_ORIGINS = originalDocumentsAllowedOrigins;
  await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

test('Jira uniqueness blocks duplicate creation and opens the existing Spec', async ({ page }) => {
  const original = await app.workspace.createSpec({ ticketId: 'JIRAUNIQUE-1', title: 'Existing status scope', workflowKind: 'documentation' });
  const count = (await app.workspace.listSpecs()).length;
  const executed = turns.length;
  await page.goto(url);
  await page.getByRole('button', { name: '＋ Create specification', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Create specification', exact: true });
  await dialog.getByLabel('Ticket ID', { exact: true }).fill(' jiraunique-1 ');
  await dialog.getByLabel('Description', { exact: true }).fill('Do not create a duplicate.');
  const open = dialog.getByRole('link', { name: 'Open existing specification', exact: true });
  await expect(open).toHaveAttribute('href', '/specs/' + original.specId);
  await expect(dialog.getByRole('button', { name: 'Create & Start', exact: true })).toBeDisabled();
  await expect(dialog).toContainText('Existing status scope');
  await open.click();
  await expect(page).toHaveURL(url + '/specs/' + original.specId);
  expect((await app.workspace.listSpecs()).length).toBe(count);
  expect(turns.length).toBe(executed);
});

test('Jira uniqueness displays old duplicates without choosing or modifying a Spec', async ({ page }) => {
  const store = await app.workspace.centers.getStore('local');
  const one = await store.createSpec({ ticketId: 'JIRAUNIQUE-2', title: 'Lifecycle scope' });
  const two = await store.createSpec({ ticketId: 'jiraunique-2', title: 'Status scope' });
  await page.goto(url);
  await page.getByRole('button', { name: '＋ Create specification', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Create specification', exact: true });
  await dialog.getByLabel('Ticket ID', { exact: true }).fill('JIRAUNIQUE-2');
  await expect(dialog).toContainText('2 specifications already use Jira JIRAUNIQUE-2');
  await expect(dialog.getByRole('link', { name: 'View existing specifications', exact: true })).toHaveAttribute('href', '/?q=JIRAUNIQUE-2');
  await expect(dialog.getByRole('button', { name: 'Create & Start', exact: true })).toBeDisabled();
  expect((await store.readSpec(one.specId)).title).toBe('Lifecycle scope');
  expect((await store.readSpec(two.specId)).title).toBe('Status scope');
});

test('Jira uniqueness lookup failures block submission until a successful retry', async ({ page }) => {
  let failing = true;
  await page.route('**/api/workspace/jira-specs?*', async route => {
    if (failing) await route.fulfill({ status: 503, json: { error: 'Lookup unavailable' } });
    else await route.continue();
  });
  await page.goto(url);
  await page.getByRole('button', { name: '＋ Create specification', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Create specification', exact: true });
  await dialog.getByLabel('Ticket ID', { exact: true }).fill('JIRAUNIQUE-3');
  await dialog.getByLabel('Description', { exact: true }).fill('New independent scope.');
  await expect(dialog).toContainText('Lookup unavailable');
  await expect(dialog.getByRole('button', { name: 'Create & Start', exact: true })).toBeDisabled();
  failing = false;
  await dialog.getByRole('button', { name: 'Retry Jira check', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Create & Start', exact: true })).toBeEnabled();
});

test('Jira uniqueness handles a creation conflict after a successful precheck', async ({ page }) => {
  await page.goto(url);
  await page.getByRole('button', { name: '＋ Create specification', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Create specification', exact: true });
  await dialog.getByLabel('Ticket ID', { exact: true }).fill('JIRAUNIQUE-4');
  await dialog.getByLabel('Description', { exact: true }).fill('New scope.');
  await expect(dialog.getByRole('button', { name: 'Create & Start', exact: true })).toBeEnabled();
  const original = await app.workspace.createSpec({ ticketId: 'JIRAUNIQUE-4', title: 'Created by another request' });
  const executed = turns.length;
  await dialog.getByRole('button', { name: 'Create & Start', exact: true }).click();
  await expect(dialog.getByRole('link', { name: 'Open existing specification', exact: true })).toHaveAttribute('href', '/specs/' + original.specId);
  await expect(dialog.getByRole('button', { name: 'Create & Start', exact: true })).toBeDisabled();
  expect((await app.workspace.centers.listSpecs()).filter((item: any) => item.metadata.ticketId === 'JIRAUNIQUE-4')).toHaveLength(1);
  expect(turns.length).toBe(executed);
});

test('Jira uniqueness ignores a late lookup after the ticket changes', async ({ page }) => {
  let release: () => void = () => {};
  let received: () => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const oldRequest = new Promise<void>(resolve => { received = resolve; });
  await page.route('**/api/workspace/jira-specs?*', async route => {
    if (new URL(route.request().url()).searchParams.get('ticketId') !== 'JIRAUNIQUE-5') { await route.continue(); return; }
    received(); await held;
    await route.fulfill({ json: { ticketId: 'JIRAUNIQUE-5', existingSpecs: [{ specId: 'old-result', remoteId: 'local', title: 'Stale old lookup' }] } }).catch(() => {});
  });
  try {
    await page.goto(url);
    await page.getByRole('button', { name: '＋ Create specification', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Create specification', exact: true });
    await dialog.getByLabel('Ticket ID', { exact: true }).fill('JIRAUNIQUE-5');
    await oldRequest;
    await dialog.getByLabel('Ticket ID', { exact: true }).fill('JIRAUNIQUE-6');
    await dialog.getByLabel('Description', { exact: true }).fill('Current ticket scope.');
    await expect(dialog.getByRole('button', { name: 'Create & Start', exact: true })).toBeEnabled();
    release();
    await expect(dialog.getByRole('link', { name: 'Open existing specification', exact: true })).toHaveCount(0);
    await expect(dialog).not.toContainText('Stale old lookup');
  } finally { release(); }
});

test('failed repository cards offer scoped retry and confirmed removal', async ({ page }, info) => {
  const snapshot = await app.workspace.repositoryPresets('coupon-center');
  await app.workspace.addRepositoryPreset('coupon-center', { urls: [join(home, 'retry-service.git'), join(home, 'remove-service.git')], expectedBlob: snapshot.expectedBlob, requestId: 'failed-card-actions' });
  await app.workspace.whenIdle();
  const repo = (await app.workspace.config.read()).codingRepositories.find((entry: any) => entry.name === 'retry-service');
  await seed('retry-service');
  const originalRetry = app.workspace.config.retryCodingCache.bind(app.workspace.config);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  app.workspace.config.retryCodingCache = async (repoId: string) => { if (repoId === repo.repoId) await gate; return originalRetry(repoId); };
  try {
    await page.goto(url);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Remote settings', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Remote settings', exact: true });
    const workspace = settings.getByRole('region', { name: 'Coupon center', exact: true });
    const retryCard = workspace.getByRole('article', { name: 'retry-service', exact: true });
    const removeCard = workspace.getByRole('article', { name: 'remove-service', exact: true });
    await expect(retryCard.getByText('Initialization failed', { exact: true })).toBeVisible();
    await expect(removeCard.getByRole('button')).toHaveCount(2);
    await expect(workspace.getByRole('article', { name: 'coupon-api', exact: true }).getByRole('button')).toHaveCount(0);
    const retryIcon = retryCard.getByRole('button', { name: 'Retry initialization for retry-service', exact: true }).locator('svg');
    expect(await retryIcon.evaluate(node => node.getBoundingClientRect().width)).toBeGreaterThan(8);
    await workspace.locator('.ws-repo-grid').screenshot({ path: info.outputPath('failed-repository-cards.png') });
    const retryResponse = page.waitForResponse(response => response.url().endsWith('/repositories/' + repo.repoId + '/retry') && response.request().method() === 'POST');
    await retryCard.getByRole('button', { name: 'Retry initialization for retry-service', exact: true }).click();
    expect((await retryResponse).ok()).toBe(true);
    await expect(retryCard.getByText('Initializing…', { exact: true })).toBeVisible();
    await expect(retryCard.getByRole('button')).toHaveCount(0);
    release();
    await app.workspace.whenIdle();
    await expect(retryCard.getByText('Initializing…', { exact: true })).toHaveCount(0);
    await expect(retryCard.getByText('Initialization failed', { exact: true })).toHaveCount(0);
    await removeCard.getByRole('button', { name: 'Remove remove-service', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: 'Remove failed repository', exact: true });
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(removeCard).toBeVisible();
    await removeCard.getByRole('button', { name: 'Remove remove-service', exact: true }).click();
    await confirm.getByRole('button', { name: 'Remove repository', exact: true }).click();
    await expect(confirm).toHaveCount(0);
    await expect(removeCard).toHaveCount(0);
    expect((await app.workspace.repositoryPresets('coupon-center')).repositories.some((entry: any) => entry.url === join(home, 'remove-service.git'))).toBe(false);
    await expect(retryCard).toBeVisible();
  } finally { release(); app.workspace.config.retryCodingCache = originalRetry; await app.workspace.whenIdle(); }
});

test('pending failed-repository removal remains recoverable after shared initialization succeeds', async ({ page }) => {
  const snapshot = await app.workspace.repositoryPresets('coupon-center');
  await app.workspace.addRepositoryPreset('coupon-center', { urls: [join(home, 'pending-service.git')], expectedBlob: snapshot.expectedBlob, requestId: 'pending-card' });
  await app.workspace.whenIdle();
  const repo = (await app.workspace.config.read()).codingRepositories.find((entry: any) => entry.name === 'pending-service');
  await writeFile(join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  try {
    await page.goto(url);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Remote settings', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Remote settings', exact: true });
    const workspace = settings.getByRole('region', { name: 'Coupon center', exact: true });
    const card = workspace.getByRole('article', { name: 'pending-service', exact: true });
    await card.getByRole('button', { name: 'Remove pending-service', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: 'Remove failed repository', exact: true });
    await confirm.getByRole('button', { name: 'Remove repository', exact: true }).click();
    await expect(confirm.getByRole('alert')).toContainText('push');
    await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
    await rm(join(bare, 'hooks', 'pre-receive'));
    await seed('pending-service');
    await app.workspace.config.importCodingPresets('local', { schemaVersion: 1, repositories: [{ name: repo.name, url: repo.url }] });
    await app.workspace.retryRepositoryInitialization('local', repo.repoId);
    await app.workspace.whenIdle();
    await expect(card.getByRole('button')).toHaveCount(0);
    await workspace.getByRole('button', { name: 'Resolve pending removal', exact: true }).click();
    await expect(workspace.getByRole('button', { name: 'Resolve pending removal', exact: true })).toHaveCount(0);
    await expect(card).toBeVisible();
    expect((await app.workspace.repositoryPresets('coupon-center')).pendingRemoval).toBeNull();
    const available = await seed('after-pending');
    await workspace.getByRole('button', { name: '＋ Add repo', exact: true }).click();
    const adding = page.getByRole('dialog', { name: 'Add business repositories', exact: true });
    await adding.getByLabel('Repository URLs').fill(available.remote);
    await adding.getByRole('button', { name: 'Save to workspace', exact: true }).click();
    await expect(adding).toHaveCount(0);
    await expect(workspace.getByRole('article', { name: 'after-pending', exact: true })).toBeVisible();
  } finally { await rm(join(bare, 'hooks', 'pre-receive'), { force: true }); await app.workspace.whenIdle(); }
});

test('history comments are collapsed and read-only during Revise and disappear after archival', async ({ page }, info) => {
  const spec = await app.workspace.createSpec({ ticketId: 'HISTORY-COMMENTS', title: 'Review comment results', autoRun: true });
  await app.workspace.whenIdle();
  await page.goto(url + '/specs/' + spec.specId);
  await expect(page.getByRole('button', { name: 'Revise', exact: true })).toBeVisible();
  await selectForComment(page.locator('.ws-document .md-body p').first());
  await page.getByPlaceholder('Add your revision note…').fill('这个 BO 和需求无关');
  await page.getByRole('dialog', { name: 'Add comment', exact: true }).getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Revise', exact: true }).click();
  await page.getByPlaceholder('Overall revision comment (optional)…').fill('保留 API 契约');
  const request = page.waitForRequest(request => request.url().endsWith('/shared/revise') && request.method() === 'POST');
  await page.getByRole('button', { name: 'Request revision', exact: true }).click();
  expect((await request).postDataJSON().reviewComments).toHaveLength(2);
  const history = page.locator('.ws-history-comments');
  await expect(history.locator('summary')).toHaveText('History comments · 2');
  await expect(history.locator('ol')).not.toBeVisible();
  await page.screenshot({ path: info.outputPath('history-collapsed.png') });
  await history.locator('summary').focus(); await page.keyboard.press('Enter');
  await expect(history.locator('ol')).toBeVisible();
  await expect(history).toContainText('这个 BO 和需求无关');
  await expect(history).toContainText('已在 6.2 中移除该 BO 的描述。');
  await expect(history.locator('button, textarea, input')).toHaveCount(0);
  await expect(page.locator('.ws-comment-list')).toHaveCount(0);
  const refreshed = page.waitForResponse(response => response.url().includes('/shared/artifact?stageId=spec') && response.ok());
  app.workspace.notify({ specId: spec.specId, scope: 'shared' });
  await refreshed;
  await expect(history.locator('summary')).toHaveText('History comments · 2');
  await expect(history).toHaveAttribute('open', '');
  await history.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('history-expanded.png') });
  await page.reload();
  await expect(history.locator('summary')).toHaveText('History comments · 2');
  await expect(history.locator('ol')).not.toBeVisible();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(history).toHaveCount(0);
  await page.goto(url + '/specs/' + spec.specId + '?stage=spec');
  await expect(page.getByRole('region', { name: 'Stage content' })).toContainText('Only the relevant API contract remains.');
  await expect(history).toHaveCount(0);
});

test('Jira milestones include missing repositories and require human delivery evidence before completion', async ({ page }, info) => {
  const originalMappings = await app.workspace.config.mappings();
  await app.workspace.config.mutate((config: any) => { config.centers.find((center: any) => center.remoteId === 'coupon-center').url = 'https://github.com/team/spec-workspace.git'; });
  try {
    const metadata = await app.workspace.createSpec({ ticketId: 'JIRASTATUS-1', title: 'Delivery acceptance', remoteId: 'coupon-center' });
    const { store } = await app.workspace.centers.findSpec(metadata.specId);
    const { createWorkflow } = await import('../dist/workspace/models.js');
    const { fingerprint } = await import('../dist/core/check-runner.js');
    const sharedTarget = { specId: metadata.specId, scope: 'shared' };
    const shared = (await store.readFlow(sharedTarget)).workflow; shared.sharedVersion = 'reviewed-shared'; shared.stages.forEach((stage: any) => { stage.gate = { status: 'approved' }; }); await store.saveWorkflow(sharedTarget, shared);
    await app.workspace.setMapping(backendId, backendPath); await app.workspace.setMapping(frontendId, frontendPath);
    const readyRepository = async (repoId: string, path: string) => {
      const target = { specId: metadata.specId, scope: 'dev', repoId }; const flow = createWorkflow(target, shared.sharedVersion); const source = await fingerprint(path);
      flow.currentStageId = 'ops'; flow.stages.forEach((stage: any) => {
        stage.gate = { status: 'approved' }; flow.approvals.push({ stageId: stage.id, eventId: stage.id + '-' + repoId, revision: 0, actor: 'human', at: 'now', sharedVersion: shared.sharedVersion, codeFingerprint: source });
        if (stage.id === 'test' || stage.id === 'build') stage.evidence = { runId: stage.id + '-' + repoId, stageId: stage.id, command: 'fixture', args: [], exitCode: 0, startedAt: 'now', finishedAt: 'now', codeFingerprint: source, codeChanged: false, timedOut: false, outputTruncated: false, outputPath: '', coverage: 1 };
        if (stage.id === 'develop') stage.subtasks = [{ id: 'task', description: 'Delivered change', dependencies: [], completed: true, status: 'done', attempt: 1, review: { id: 'review', status: 'approved', developRevision: 0, taskAttempt: 1, codeFingerprint: source, reportPath: 'reviews/task.md', submittedAt: 'now' } }];
      }); await store.saveWorkflow(target, flow);
    };
    await readyRepository(backendId, backendPath);
    await page.goto(url + '/specs/' + metadata.specId);
    await expect(page.getByRole('region', { name: 'Jira milestones', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Final delivery acceptance', exact: true })).toHaveCount(0);
    expect(jiraTransitionsWritten.filter(item => item.key === 'JIRASTATUS-1')).toHaveLength(0);
    await readyRepository(frontendId, frontendPath);
    // The independent E2E design page stays read-only even when coding delivery is eligible.
    const e2eTarget = { specId: metadata.specId, scope: 'e2e' as const };
    const e2eFlow = createWorkflow(e2eTarget, shared.sharedVersion);
    e2eFlow.stages[0].gate = { status: 'approved' }; await store.saveWorkflow(e2eTarget, e2eFlow);
    await page.goto(url + '/specs/' + metadata.specId + '/e2e');
    await expect(page.getByText('E2E test design is approved.', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Jira status', { exact: true })).toContainText('Open');
    await expect(page.getByRole('button', { name: 'Final delivery acceptance', exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Open Dev', exact: true })).toHaveCount(0);
    expect(jiraTransitionsWritten.filter(item => item.key === 'JIRASTATUS-1')).toHaveLength(0);
    expect(jiraCommentsWritten.filter(item => item.key === 'JIRASTATUS-1')).toHaveLength(0);
    await page.getByRole('link', { name: 'View Spec', exact: true }).click();
    await page.getByRole('button', { name: 'Final delivery acceptance', exact: true }).click();
    const panel = page.getByRole('dialog', { name: 'Final delivery acceptance', exact: true });
    const accept = panel.getByRole('button', { name: 'Accept delivery and complete Jira', exact: true }); await expect(accept).toBeDisabled();
    await panel.getByLabel('Delivery evidence for coupon-api', { exact: true }).fill('https://ci.example/releases/api');
    await panel.getByLabel('Delivery evidence for storefront', { exact: true }).fill('https://ci.example/releases/ui'); await expect(accept).toBeDisabled();
    await panel.getByRole('checkbox').check(); await expect(accept).toBeEnabled();
    const requestPromise = page.waitForRequest(request => request.url().endsWith('/jira-milestones/accept'));
    await accept.click(); const input = (await requestPromise).postDataJSON(); expect(input.accepted).toBe(true); expect(input.expectedDigest).toMatch(/^[a-f0-9]{64}$/); expect(input.deliveries).toHaveLength(2);
    await expect(panel).not.toBeVisible(); await app.workspace.whenIdle();
    expect(jiraTransitionsWritten.filter(item => item.key === 'JIRASTATUS-1' && item.destination === 'Resolved')).toHaveLength(1);
    await page.reload(); await expect(page.getByLabel('Jira status', { exact: true })).toContainText('Resolved');
    await page.getByRole('button', { name: 'View delivery acceptance', exact: true }).click(); await expect(panel).toContainText('Human delivery acceptance recorded.'); await expect(panel.getByRole('button', { name: 'Accept delivery and complete Jira', exact: true })).toHaveCount(0);
    await panel.getByRole('button', { name: 'Close', exact: true }).click();
    await page.screenshot({ path: info.outputPath('jira-status-accepted.png'), fullPage: true });
  } finally {
    await app.workspace.config.mutate((config: any) => { config.centers.find((center: any) => center.remoteId === 'coupon-center').url = bare; });
    await writeFile(join(home, 'registry.json'), JSON.stringify(originalMappings));
  }
});

test('Jira status refreshes remote changes and reuses configured Jira MCP authentication without synchronization panels', async ({ page }, info) => {
  const metadata = await app.workspace.createSpec({ ticketId: 'JIRAVIEW-1', title: 'Current Jira status', remoteId: 'coupon-center', autoRun: true }); await app.workspace.whenIdle();
  let remoteStatus = 'Open'; let authRequired = false; let reads = 0;
  await page.route('**/api/workspace/specs/' + metadata.specId + '/jira-status*', route => { reads++; return route.fulfill({ json: { issueKey: 'JIRAVIEW-1', issueUrl: 'https://jira.example.test/browse/JIRAVIEW-1', profileId: 'fixture', status: authRequired ? null : { name: remoteStatus }, ...(authRequired ? { failure: 'auth_required' } : {}) } }); });
  await page.route('**/api/integrations/jira/authenticate', route => { expect(route.request().postDataJSON()).toEqual({ profileId: 'fixture' }); authRequired = false; remoteStatus = 'Done'; return route.fulfill({ json: { authenticated: true } }); });
  await page.clock.install(); await page.goto(url + '/specs/' + metadata.specId);
  const badge = page.getByLabel('Jira status', { exact: true }); await expect(badge).toContainText('Open');
  await expect(badge.getByRole('link')).toHaveAttribute('href', 'https://jira.example.test/browse/JIRAVIEW-1');
  await expect(page.getByRole('region', { name: 'Jira comments', exact: true })).toHaveCount(0); await expect(page.getByRole('region', { name: 'Jira milestones', exact: true })).toHaveCount(0);
  const before = reads; remoteStatus = 'In Progress'; await page.clock.fastForward(30_000); await expect(badge).toContainText('In Progress'); expect(reads).toBeGreaterThan(before);
  await page.screenshot({ path: info.outputPath('jira-status-compact.png'), fullPage: true });
  authRequired = true; await page.clock.fastForward(30_000); await expect(badge.getByRole('button', { name: 'Jira · Sign in', exact: true })).toBeVisible(); await expect(badge).not.toContainText('In Progress');
  await badge.getByRole('button', { name: 'Jira · Sign in', exact: true }).click(); await expect(badge).toContainText('Done');
  expect(jiraTransitionsWritten.filter(item => item.key === 'JIRAVIEW-1')).toHaveLength(0); expect(jiraCommentsWritten.filter(item => item.key === 'JIRAVIEW-1')).toHaveLength(0);
});

test('automatic Jira approval comments preserve fixed links and never replay an uncertain write', async ({ page }) => {
  await app.workspace.config.mutate((config: any) => { config.centers.find((center: any) => center.remoteId === 'coupon-center').url = 'git@github.com:team/spec-workspace.git'; });
  try {
    const seeded = await app.workspace.createSpec({ ticketId: 'JIRAMVP-1', title: 'Jira approval comments', remoteId: 'coupon-center', autoRun: true });
    await app.workspace.whenIdle(); await page.goto(url + '/specs/' + seeded.specId); const target = { specId: seeded.specId, scope: 'shared' };
    await expect(page.getByRole('region', { name: 'Jira comments', exact: true })).toHaveCount(0);
    expect(jiraCommentsWritten.filter(item => item.key === 'JIRAMVP-1')).toHaveLength(0); jiraNextFailure = 'auth_required';
    const approvalRequest = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/shared/approve'));
    const expectedBindingVersion = (await app.workspace.getFlow(target)).jiraComments.binding.version;
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    expect((await approvalRequest).postDataJSON().jiraBindingVersion).toBe(expectedBindingVersion);
    await expect.poll(async () => (await app.workspace.jiraComments.state(target)).jobs[0]?.status).toBe('auth_required');
    const job = (await app.workspace.jiraComments.state(target)).jobs[0]; await app.workspace.jiraComments.retry(target, job.id); await app.workspace.whenIdle();
    expect((await app.workspace.jiraComments.state(target)).jobs[0].status).toBe('succeeded');
    const history = await app.workspace.history(target); const written = jiraCommentsWritten.filter(item => item.key === 'JIRAMVP-1');
    expect(written).toHaveLength(2); expect(written[1].comment).toBe(written[0].comment); expect(written[0].comment).toContain('/blob/' + history.approvals[0].commit + '/team/specs/' + seeded.specId + '/shared/artifacts/spec.md');
    await page.reload(); expect(jiraCommentsWritten.filter(item => item.key === 'JIRAMVP-1')).toHaveLength(2);
    await page.getByRole('button', { name: 'Start', exact: true }).click(); await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
    jiraNextFailure = 'uncertain'; await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect.poll(async () => (await app.workspace.jiraComments.state(target)).jobs.find((item: any) => item.status === 'uncertain')?.status).toBe('uncertain');
    const uncertain = (await app.workspace.jiraComments.state(target)).jobs.find((item: any) => item.status === 'uncertain');
    await expect(app.workspace.jiraComments.retry(target, uncertain.id)).rejects.toThrow(/cannot retry/i);
    await expect(page.getByRole('link', { name: 'Open Dev', exact: true })).toBeVisible();
  } finally { await app.workspace.config.mutate((config: any) => { config.centers.find((center: any) => center.remoteId === 'coupon-center').url = bare; }); }
});

test('retries a rejected approval without duplicate events and adds the legacy Jira comment after publication', async ({ page }) => {
  await app.workspace.config.mutate((config: any) => { config.centers.find((center: any) => center.remoteId === 'coupon-center').url = 'https://github.com/team/spec-workspace.git'; });
  const seeded = await app.workspace.createSpec({ ticketId: 'JIRAFAIL-1', title: 'Signed approval recovery', remoteId: 'coupon-center', autoRun: true });
  await app.workspace.whenIdle();
  const target = { specId: seeded.specId, scope: 'shared' };
  const store = (await app.workspace.centers.findSpec(seeded.specId)).store;
  const hook = join(bare, 'hooks', 'pre-receive');
  await writeFile(hook, '#!/bin/sh\necho "GH013: Commits must have verified signatures" >&2\nexit 1\n', { mode: 0o755 });
  try {
    await page.goto(url + '/specs/' + seeded.specId);
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByText('GitHub requires verified commit signatures.', { exact: false })).toBeVisible();
    await expect(page.locator('.ws-approval-status details pre')).not.toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Reopen stage', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Retry approval', exact: true })).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Retry approval', exact: true })).toBeEnabled();
    expect(jiraCommentsWritten.filter(item => item.key === 'JIRAFAIL-1')).toHaveLength(0);
    const intents = await store.listIntents(target); expect(intents).toHaveLength(1);
    delete intents[0].jiraCommentPlan; await store.saveIntent(target, intents[0]);
    await rm(hook);
    await page.getByRole('button', { name: 'Retry approval', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
    await app.workspace.whenIdle();
    const complete = await store.listIntents(target); expect(complete).toHaveLength(1);
    expect(complete[0].eventId).toBe(intents[0].eventId); expect(complete[0].status).toBe('complete');
    expect(complete[0].jiraCommentPlan).toBeDefined();
    const writes = jiraCommentsWritten.filter(item => item.key === 'JIRAFAIL-1'); expect(writes).toHaveLength(1);
    expect(writes[0].comment).toContain('/blob/' + complete[0].commit);
  } finally {
    await rm(hook, { force: true });
    await app.workspace.config.mutate((config: any) => { config.centers.find((center: any) => center.remoteId === 'coupon-center').url = bare; });
  }
});

test('shared approval waits Start, Dev uses mapped directories and repository progress stays independent', async ({ page }, info) => {
  test.setTimeout(90000); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  // The demo creation UI offers documentation only. Seed an existing standard workflow
  // to retain coverage of mapped development and independent repository progress.
  const seeded = await app.workspace.createSpec({ ticketId: 'COUPON-1', title: 'Coupon validation across backend and storefront', workflowKind: 'standard', remoteId: 'coupon-center', autoRun: true });
  await app.workspace.whenIdle();
  await page.goto(url + '/specs/' + seeded.specId);
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Workflow stages' }).getByRole('button')).toHaveCount(2);
  await expect(page.locator('.ws-stage-heading')).toContainText('AI: done');
  await expect(page.locator('.ws-stage-heading')).toContainText('Gate: pending review');
  await page.getByRole('button', { name: 'Execution details', exact: true }).click();
  const execution = page.getByRole('dialog', { name: 'Execution details', exact: true });
  await expect(execution).toBeVisible(); await expect(execution).toContainText('Directory');
  await expect(page.locator('dialog')).toHaveCount(0);
  const executionTrigger = (await page.getByRole('button', { name: 'Execution details', exact: true }).boundingBox())!;
  expect((await execution.boundingBox())!.y).toBeGreaterThanOrEqual(executionTrigger.y + executionTrigger.height);
  await page.keyboard.press('Escape');
  const createdSpec = (await app.workspace.listSpecs()).find((item: any) => item.metadata.ticketId === 'COUPON-1');
  const approvalStore = (await app.workspace.centers.findSpec(createdSpec.specId)).store;
  const ignorePath = join(approvalStore.checkout, '.gitignore');
  const ignoreContent = await readFile(ignorePath, 'utf8') + 'fixture-cache/\n';
  await writeFile(ignorePath, ignoreContent); git(approvalStore.checkout, 'add', '.gitignore');
  const stagedIgnore = git(approvalStore.checkout, 'ls-files', '--stage', '.gitignore');
  const count = turns.length; await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeEnabled(); expect(turns).toHaveLength(count);
  await expect(page.getByRole('button', { name: 'Select REQUIREMENTS', exact: true })).toHaveAttribute('aria-current', 'step');
  expect((await app.workspace.history({ specId: createdSpec.specId, scope: 'shared' })).approvals).toHaveLength(1);
  expect(await readFile(ignorePath, 'utf8')).toBe(ignoreContent);
  expect(git(approvalStore.checkout, 'ls-files', '--stage', '.gitignore')).toBe(stagedIgnore);
  await page.getByRole('button', { name: 'Start', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Interface / BO contracts', exact: true })).toBeVisible();
  await expect(page.locator('.ws-document .md-body')).toContainText('POST /coupons/validate');
  await expect(page.locator('.ws-document .ws-contract, .ws-document .ws-criterion')).toHaveCount(0);
  const requirement = await app.workspace.artifact({ specId: createdSpec.specId, scope: 'shared' }, 'requirements');
  expect(requirement.artifact).toEqual({ kind: 'markdown', path: 'artifacts/requirements.md' });
  await expect(readFile(join(approvalStore.flowPath({ specId: createdSpec.specId, scope: 'shared' }), 'artifacts/requirements.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  await page.screenshot({ path: info.outputPath('requirements-markdown.png'), fullPage: true });
  await page.getByRole('button', { name: 'Approve', exact: true }).click(); await expect(page.getByRole('link', { name: 'Open Dev', exact: true })).toBeVisible();
  expect(turns.filter(turn => turn.stage === 'spec' || turn.stage === 'requirements').every(turn => turn.cwd === join(home, 'cache'))).toBe(true);
  await page.getByRole('link', { name: 'Open Dev', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Workflow stages' }).getByRole('button')).toHaveCount(6);
  await expect(page.getByRole('heading', { name: 'Choose a repository to begin', exact: true })).toBeVisible();
  await expect(page.locator('.ws-breadcrumb .ws-center-tag')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'View Spec', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Repository', exact: true }).click(); await page.getByRole('option', { name: 'coupon-api', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Workflow stages' }).getByRole('button')).toHaveCount(6);
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeDisabled();
  await expect(page.getByRole('heading', { name: 'Map a local directory to begin', exact: true })).toBeVisible();
  const headerMapping = page.locator('.ws-dev-header-controls').getByRole('button', { name: 'Map local directory', exact: true });
  const selector = await page.getByRole('button', { name: 'Repository', exact: true }).boundingBox(); const mapping = await headerMapping.boundingBox(); expect(selector!.x).toBeLessThan(mapping!.x); expect(Math.abs(selector!.y - mapping!.y)).toBeLessThan(3);
  await headerMapping.click(); await expect(page.getByRole('dialog', { name: 'Map local development directory', exact: true })).toBeVisible(); await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('region', { name: 'Stage content', exact: true }).getByRole('button', { name: 'Map local directory', exact: true }).click();
  await page.route('**/api/workspace/directories/pick', route => route.fulfill({ json: { path: backendPath } }));
  await page.getByRole('button', { name: 'Browse for local directory', exact: true }).click();
  await expect(page.getByRole('status', { name: 'Local directory', exact: true })).toHaveText(backendPath); await page.getByRole('button', { name: 'Save mapping', exact: true }).click();
  await expect(page.locator('.ws-dev-header-controls')).toContainText(backendPath);
  await expect(page.getByRole('heading', { name: 'Map a local directory to begin', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Map local directory', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Change directory', exact: true }).click(); await expect(page.getByRole('status', { name: 'Local directory', exact: true })).toHaveText(backendPath); await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeEnabled(); await page.getByRole('button', { name: 'Start', exact: true }).click(); await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Approve', exact: true }).click(); await expect(page.getByRole('button', { name: 'Select DEVELOP', exact: true })).toHaveAttribute('aria-current', 'step');
  const beforeSwitch = turns.length; await page.getByRole('button', { name: 'Repository', exact: true }).click(); await page.getByRole('option', { name: 'storefront', exact: true }).click();
  await expect(page.locator('.ws-breadcrumb strong')).toHaveText('COUPON-1');
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeDisabled(); expect(turns).toHaveLength(beforeSwitch);
  await expect(page.getByRole('heading', { name: 'Map a local directory to begin', exact: true })).toBeVisible();
  await expect(page.locator('.ws-dev-header-controls')).not.toContainText(backendPath);
  await page.getByRole('button', { name: 'Repository', exact: true }).click(); await page.getByRole('option', { name: 'coupon-api', exact: true }).click(); await expect(page.getByRole('button', { name: 'Select DEVELOP', exact: true })).toHaveAttribute('aria-current', 'step');
  await page.getByRole('button', { name: 'Start', exact: true }).click(); await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeVisible(); await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Start implementation', exact: true })).toBeEnabled(); const beforeImplementation = turns.length; await page.waitForTimeout(150); expect(turns).toHaveLength(beforeImplementation);
  await page.getByRole('button', { name: 'Start implementation', exact: true }).click(); await expect(page.getByRole('button', { name: 'Approve & next', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'View development plan', exact: true }).click();
  const refreshedReports = page.waitForResponse(r => r.url().includes('/dev/' + backendId + '/reports') && r.request().method() === 'GET');
  app.workspace.notify({ specId: (await app.workspace.listSpecs()).find((spec: any) => spec.metadata.ticketId === 'COUPON-1').specId, scope: 'dev', repoId: backendId });
  await refreshedReports; await expect(page.locator('.ws-report .md-body')).toContainText('Coupon validation');
  await expect(page.getByRole('button', { name: 'Approve & next', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: /Implement coupon validation/ }).click();
  await page.getByRole('button', { name: 'Approve & next', exact: true }).click(); await expect(page.getByRole('button', { name: 'Select TEST', exact: true })).toHaveAttribute('aria-current', 'step'); await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
  expect(turns.filter(turn => turn.cwd !== join(home, 'cache')).every(turn => turn.cwd === backendPath)).toBe(true); expect(git(backendPath, 'branch', '--show-current')).toBe('feature/coupon');
  for (const width of [1440, 1024, 390]) { await page.setViewportSize({ width, height: 900 }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await expect(page.locator('.ws-foot')).toBeInViewport(); await page.screenshot({ path: info.outputPath('dev-' + width + '.png') }); }
  await page.goto(url + '/specs/' + createdSpec.specId); await expect(page.getByRole('link', { name: 'Open Dev', exact: true })).toBeVisible();
  const beforePreview = turns.length;
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('Unavailable')) } }));
  const ideTrigger = page.getByRole('button', { name: 'Continue in IDE', exact: true });
  await ideTrigger.click();
  const idePopover = page.getByRole('dialog', { name: 'Continue in IDE context', exact: true });
  await expect(idePopover).toBeVisible(); await expect(page.locator('dialog')).toHaveCount(0);
  const ideContext = idePopover.getByLabel('IDE context', { exact: true });
  await expect(ideContext).toHaveValue(/specflow COUPON-1/);
  expect(await ideContext.inputValue()).toContain(createdSpec.specId);
  expect(await ideContext.inputValue()).toContain('get_workspace_flow');
  const documentStore = (await app.workspace.centers.findSpec(createdSpec.specId)).store;
  expect(await ideContext.inputValue()).toContain('Shared documents directory: ' + documentStore.flowPath({ specId: createdSpec.specId, scope: 'shared' }));
  expect(await ideContext.inputValue()).not.toContain('Validate the coupon before checkout');
  expect(await ideContext.inputValue()).not.toContain('Request: code, cartId');
  expect(await ideContext.inputValue()).not.toContain('"stages":');
  const ideTriggerBox = (await ideTrigger.boundingBox())!; const ideBox = (await idePopover.boundingBox())!;
  expect(ideBox.y).toBeGreaterThanOrEqual(ideTriggerBox.y + ideTriggerBox.height);
  expect(ideBox.x).toBeGreaterThanOrEqual(8); expect(ideBox.x + ideBox.width).toBeLessThanOrEqual(382);
  await idePopover.getByRole('button', { name: 'Copy context', exact: true }).click();
  await expect(idePopover.getByRole('status')).toContainText('Clipboard unavailable');
  await page.evaluate(() => { navigator.clipboard.writeText = async text => { sessionStorage.setItem('copiedIDEContext', text); }; });
  await idePopover.getByRole('button', { name: 'Copy context', exact: true }).click();
  await expect(idePopover.getByRole('status')).toHaveText('Context copied.');
  expect(await page.evaluate(() => sessionStorage.getItem('copiedIDEContext'))).toBe(await ideContext.inputValue());
  expect(turns).toHaveLength(beforePreview);
  await page.screenshot({ path: info.outputPath('ide-context-popover.png') });
  await page.keyboard.press('Escape'); await expect(idePopover).toHaveCount(0); await expect(ideTrigger).toBeFocused();
  await ideTrigger.click(); await expect(idePopover).toBeVisible();
  await page.getByRole('button', { name: 'Execution details', exact: true }).click();
  await expect(idePopover).toHaveCount(0);
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await page.getByRole('button', { name: 'View SPEC revision 0', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('heading', { name: 'Coupon validation', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('link', { name: 'Board', exact: false }).click(); await page.getByRole('link', { name: 'E2E Test', exact: true }).last().click(); await expect(page.getByRole('heading', { name: 'E2E Test' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('directory mapping is available before shared approval creates a Dev workflow', async ({ page }, info) => {
  const spec = await app.workspace.createSpec({ ticketId: 'MAP-1', title: 'Map before shared approval' });
  await page.goto(url + '/specs/' + spec.specId + '/dev');
  await page.getByRole('button', { name: 'Repository', exact: true }).click(); await page.getByRole('option', { name: 'storefront', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Map a local directory to begin', exact: true })).toBeVisible();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const selector = await page.getByRole('button', { name: 'Repository', exact: true }).boundingBox();
    const mapping = await page.locator('.ws-dev-header-controls').getByRole('button', { name: 'Map local directory', exact: true }).boundingBox();
    expect(selector!.x).toBeLessThan(mapping!.x); expect(Math.abs(selector!.y - mapping!.y)).toBeLessThan(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath('unmapped-' + width + '.png') });
  }
  await page.getByRole('region', { name: 'Stage content', exact: true }).getByRole('button', { name: 'Map local directory', exact: true }).click();
  let selections = 0;
  await page.route('**/api/workspace/directories/pick', route => route.fulfill({ json: { path: ++selections === 2 ? frontendPath : null } }));
  await expect(page.getByRole('dialog').getByRole('textbox', { name: 'Local directory', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save mapping', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Browse for local directory', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Browse for local directory', exact: true })).toBeEnabled();
  await expect(page.getByRole('status', { name: 'Local directory', exact: true })).toHaveText('No directory selected');
  await page.getByRole('button', { name: 'Browse for local directory', exact: true }).click();
  await expect(page.getByRole('status', { name: 'Local directory', exact: true })).toHaveText(frontendPath);
  await page.getByRole('button', { name: 'Browse for local directory', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Browse for local directory', exact: true })).toBeEnabled();
  await expect(page.getByRole('status', { name: 'Local directory', exact: true })).toHaveText(frontendPath);
  expect(selections).toBe(3);
  await page.screenshot({ path: info.outputPath('directory-picker.png') });
  await page.getByRole('button', { name: 'Save mapping', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.ws-dev-header-controls')).toContainText(frontendPath);
  await page.reload(); await expect(page.locator('.ws-dev-header-controls')).toContainText(frontendPath);
});

test('list annotations preserve list structure across selection, editing and removal', async ({ page }, info) => {
  const spec = await app.workspace.createSpec({ ticketId: 'ANNOTATE-LIST', title: 'List review', autoRun: true });
  await app.workspace.whenIdle();
  await page.goto(url + '/specs/' + spec.specId);
  await page.getByRole('button', { name: 'Revise', exact: true }).click();
  const list = page.locator('.ws-document .md-body ul');
  const originalText = await list.textContent();
  const originalHeight = (await list.boundingBox())!.height;
  await list.evaluate(element => {
    const items = element.querySelectorAll('li');
    const range = document.createRange();
    range.setStart(items[0].firstChild!, 6);
    range.setEnd(items[1].lastChild!, 5);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await page.getByPlaceholder('Add your revision note…').fill('Clarify both questions');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(list.locator(':scope > li')).toHaveCount(3);
  expect(await list.textContent()).toBe(originalText);
  expect((await list.boundingBox())!.height).toBeCloseTo(originalHeight, 0);
  await expect(list.locator('mark li, mark p, mark ul, mark strong')).toHaveCount(0);
  expect(await list.evaluate(root => { const range = Array.from(CSS.highlights.get('specflow-comments') ?? [])[0] as Range; return range?.startContainer.parentElement?.closest('li') === root.children[0] && range?.endContainer.parentElement?.closest('li') === root.children[1]; })).toBe(true);
  await list.locator('li').first().evaluate(element => {
    const range = document.createRange(); range.setStart(element.firstChild!, 0); range.setEnd(element.firstChild!, 5);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await page.getByPlaceholder('Add your revision note…').fill('First word feedback');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.ws-revision-note')).toHaveCount(2);
  await expect.poll(() => page.evaluate(() => CSS.highlights.get('specflow-comments')?.size ?? 0)).toBe(2);
  await page.locator('.ws-revision-note').filter({ hasText: 'First word feedback' }).getByRole('button', { name: 'Remove annotation', exact: true }).click();
  await expect.poll(() => page.evaluate(() => { const ranges = Array.from(CSS.highlights.get('specflow-comments') ?? []); return ranges.length === 1 && ranges[0].toString() !== 'First'; })).toBe(true);
  await page.screenshot({ path: info.outputPath('list-annotations.png') });
  await page.getByRole('button', { name: 'Edit comment 1', exact: true }).click();
  await expect(page.getByPlaceholder('Add your revision note…')).toHaveValue('Clarify both questions');
  await page.getByPlaceholder('Add your revision note…').fill('Updated list feedback');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(list.locator(':scope > li')).toHaveCount(3);
  await page.getByRole('button', { name: 'Remove annotation', exact: true }).click();
  await expect.poll(() => page.evaluate(() => CSS.highlights.get('specflow-comments')?.size ?? 0)).toBe(0);
  expect(await list.textContent()).toBe(originalText);
});

test('workspace revision restores paragraph comments, editing and revision isolation', async ({ page }, info) => {
  const spec = await app.workspace.createSpec({ ticketId: 'ANNOTATE-1', title: 'Review paragraph comments', autoRun: true });
  await app.workspace.whenIdle();
  await page.goto(url + '/specs/' + spec.specId);
  await page.getByRole('button', { name: 'Revise', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.locator('.ws-document .md-body').evaluate(element => {
    const range = document.createRange(); range.selectNodeContents(element);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  const longQuote = page.getByRole('dialog', { name: 'Add comment', exact: true }).locator('blockquote');
  await expect(longQuote).toBeVisible();
  expect((await longQuote.textContent())!.length).toBeGreaterThan(4000);
  expect(await longQuote.evaluate(element => element.scrollHeight > element.clientHeight && getComputedStyle(element).overflowY === 'auto')).toBe(true);
  await page.getByPlaceholder('Add your revision note…').fill('Long revision feedback. '.repeat(30));
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const previewQuote = page.locator('.ws-revision-note blockquote');
  await expect(previewQuote).toHaveCSS('overflow-y', 'hidden');
  await expect(previewQuote).toHaveCSS('-webkit-line-clamp', '3');
  expect(await previewQuote.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  await expect(page.locator('.ws-revision-note p')).toHaveCSS('-webkit-line-clamp', '2');
  await page.screenshot({ path: info.outputPath('revision-preview.png') });
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  const revisionBadge = page.getByRole('button', { name: 'Revise', exact: true }).locator('.ws-revision-count');
  await expect(revisionBadge).toHaveText('1');
  await expect(revisionBadge).toHaveCSS('background-color', 'rgb(220, 38, 38)');
  await page.screenshot({ path: info.outputPath('revision-preview-badge.png') });
  await page.getByRole('button', { name: 'Revise', exact: true }).click();
  await page.getByRole('button', { name: 'Remove annotation', exact: true }).click();
  await expect(revisionBadge).toHaveCount(0);
  async function selectParagraph(index: number) {
    await page.locator('.ws-document .md-body p').nth(index).evaluate(element => {
      const range = document.createRange(); range.selectNodeContents(element);
      const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
      element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
  }
  await selectParagraph(0);
  await page.getByPlaceholder('Add your revision note…').fill('Clarify coupon eligibility');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCSS('background-color', 'rgb(0, 100, 217)');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCSS('color', 'rgb(255, 255, 255)');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => page.evaluate(() => CSS.highlights.get('specflow-comments')?.size ?? 0)).toBe(1);
  await page.getByRole('button', { name: 'Select REQUIREMENTS', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Interface / BO contracts', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Select SPEC', exact: true }).click();
  await expect(page.locator('.ws-document .md-body p').first()).toContainText('Validate the coupon before checkout');
  await expect(page.getByRole('button', { name: 'Revise', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => CSS.highlights.get('specflow-comments')?.size ?? 0)).toBe(0);
  await page.getByRole('button', { name: 'Revise', exact: true }).click();
  await selectParagraph(0);
  await page.getByPlaceholder('Add your revision note…').fill('Clarify coupon eligibility');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Edit comment 1', exact: true }).click();
  await expect(page.getByPlaceholder('Add your revision note…')).toHaveValue('Clarify coupon eligibility');
  await page.getByPlaceholder('Add your revision note…').fill('Use ACTIVE and INACTIVE only');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await selectParagraph(1);
  await page.getByPlaceholder('Add your revision note…').fill('Remove this temporary comment');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => page.evaluate(() => CSS.highlights.get('specflow-comments')?.size ?? 0)).toBe(2);
  await page.getByRole('button', { name: 'Edit comment 2', exact: true }).click();
  await page.getByRole('dialog', { name: 'Edit comment', exact: true }).getByRole('button', { name: 'Remove', exact: true }).click();
  await expect.poll(() => page.evaluate(() => CSS.highlights.get('specflow-comments')?.size ?? 0)).toBe(1);
  await expect(page.getByRole('button', { name: 'Request revision', exact: true })).toBeEnabled();
  await page.getByPlaceholder('Overall revision comment (optional)…').fill('Preserve the response contract');
  await page.screenshot({ path: info.outputPath('paragraph-revision.png') });
  const request = page.waitForRequest(request => request.url().endsWith('/shared/revise') && request.method() === 'POST');
  await page.getByRole('button', { name: 'Request revision', exact: true }).click();
  const body = (await request).postDataJSON();
  expect(body.expectedRevision).toBe(0);
  expect(body.comment).toContain('[Inline annotations]');
  expect(body.comment).toContain('Validate the coupon before checkout');
  expect(body.comment).toContain('Use ACTIVE and INACTIVE only');
  expect(body.comment).toContain('Summary: Preserve the response contract');
  expect(body.comment).not.toContain('temporary comment');
  await expect(page.getByRole('button', { name: 'Revise', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => CSS.highlights.get('specflow-comments')?.size ?? 0)).toBe(0);
  await page.getByRole('button', { name: 'Revise', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Request revision', exact: true })).toBeDisabled();
  await expect(page.getByPlaceholder('Overall revision comment (optional)…')).toHaveValue('');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Interface / BO contracts', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Revise', exact: true }).click();
  await page.locator('.ws-document .md-body p').filter({ hasText: 'Return the discount amount' }).first().evaluate(element => {
    const range = document.createRange(); range.selectNodeContents(element);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await page.getByPlaceholder('Add your revision note…').fill('Specify the discount currency');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => page.evaluate(() => CSS.highlights.get('specflow-comments')?.size ?? 0)).toBe(1);
  const requirementsRevision = page.waitForRequest(request => request.url().endsWith('/shared/revise') && request.method() === 'POST');
  await page.getByRole('button', { name: 'Request revision', exact: true }).click();
  const requirementsBody = (await requirementsRevision).postDataJSON();
  expect(requirementsBody.stageId).toBe('requirements');
  expect(requirementsBody.comment).toContain('Return the discount amount');
  expect(requirementsBody.comment).toContain('Specify the discount currency');
  await expect(page.getByRole('button', { name: 'Revise', exact: true })).toBeVisible();
});

test('Dev report paragraph revisions keep report tokens and repository drafts isolated', async ({ page }) => {
  test.setTimeout(60000);
  const spec = await app.workspace.createSpec({ ticketId: 'ANNOTATE-REPORT', title: 'Review implementation paragraphs', autoRun: true });
  const shared = { specId: spec.specId, scope: 'shared' };
  await app.workspace.whenIdle(); await app.workspace.approve(shared, { stageId: 'spec', expectedRevision: 0 });
  await app.workspace.start(shared, { stageId: 'requirements', expectedRevision: 0 }); await app.workspace.whenIdle();
  await app.workspace.approve(shared, { stageId: 'requirements', expectedRevision: 0 });
  await app.workspace.setMapping(backendId, backendPath);
  const dev = { specId: spec.specId, scope: 'dev', repoId: backendId };
  await app.workspace.ensureDev(spec.specId, backendId);
  for (const stageId of ['design', 'develop']) {
    await app.workspace.start(dev, { stageId, expectedRevision: 0 }); await app.workspace.whenIdle();
    await app.workspace.approve(dev, { stageId, expectedRevision: 0 });
  }
  await app.workspace.start(dev, { stageId: 'develop', expectedRevision: 0 }); await app.workspace.whenIdle();
  const originalReport = (await app.workspace.reports(dev))[0];
  await page.goto(url + '/specs/' + spec.specId + '/dev/' + backendId);
  let refreshedDuringEditing = false;
  async function annotateReport(note: string) {
    await page.locator('.ws-report-content .md-body p').first().evaluate(element => {
      const range = document.createRange(); range.selectNodeContents(element);
      const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
      element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    await page.getByPlaceholder('Add your revision note…').fill(note);
    if (!refreshedDuringEditing) {
      refreshedDuringEditing = true;
      const refreshed = page.waitForResponse(response => response.url().endsWith('/dev/' + backendId + '/reports') && response.status() === 200);
      await page.request.put(url + '/api/workspace/repositories/' + backendId + '/mapping', { data: { path: backendPath } });
      await refreshed;
      await expect(page.getByPlaceholder('Add your revision note…')).toHaveValue(note);
    }
    await page.getByRole('button', { name: 'Save', exact: true }).click();
  }
  await annotateReport('Do not carry this across repositories');
  await page.getByRole('button', { name: 'Repository', exact: true }).click(); await page.getByRole('option', { name: 'storefront', exact: true }).click();
  await expect.poll(() => page.evaluate(() => CSS.highlights.get('specflow-comments')?.size ?? 0)).toBe(0);
  await page.getByRole('button', { name: 'Repository', exact: true }).click(); await page.getByRole('option', { name: 'coupon-api', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Revise', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => CSS.highlights.get('specflow-comments')?.size ?? 0)).toBe(0);
  await annotateReport('Explain the changed validation logic');
  await page.getByRole('button', { name: /^Revise/ }).click();
  const request = page.waitForRequest(request => request.url().endsWith('/reports/coupon-task/review') && request.method() === 'POST');
  await page.getByRole('button', { name: 'Request revision', exact: true }).click();
  const body = (await request).postDataJSON();
  expect(body.verdict).toBe('needs_revision');
  expect(body.expectedReviewId).toBe(originalReport.review.id);
  expect(body.codeFingerprint).toBe(originalReport.review.codeFingerprint);
  expect(body.comment).toContain('Implemented coupon validation');
  expect(body.comment).toContain('Explain the changed validation logic');
  expect(body.comment).not.toContain('across repositories');
  await expect(page.getByRole('button', { name: 'Revise', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => CSS.highlights.get('specflow-comments')?.size ?? 0)).toBe(0);
});

test('failed Git publication stays on the current stage and retry advances without starting', async ({ page }) => {
  const spec = await app.workspace.createSpec({ ticketId: 'RETRY-1', title: 'Approval recovery', remoteId: 'coupon-center', autoRun: true });
  await app.workspace.whenIdle();
  const hook = join(bare, 'hooks', 'pre-receive');
  await writeFile(hook, '#!/bin/sh\nexit 1\n'); await chmod(hook, 0o755);
  try {
    await page.goto(url + '/specs/' + spec.specId);
    const rejectedApproval = page.waitForResponse(response => response.url().endsWith('/shared/approve') && response.request().method() === 'POST');
    const count = turns.length; await page.getByRole('button', { name: 'Approve', exact: true }).click();
    expect((await (await rejectedApproval).json()).error).toContain('Approval push failed');
    await expect(page.getByRole('button', { name: 'Retry approval', exact: true })).toBeVisible();
    expect((await app.workspace.getFlow({ specId: spec.specId, scope: 'shared' })).publicWorkflow.currentStageId).toBe('spec');
    await page.getByRole('link', { name: 'Board', exact: false }).click();
    const recoveryLink = page.getByRole('link').filter({ has: page.getByText('RETRY-1', { exact: true }) });
    await expect(page.locator('.ws-spec-row').filter({ has: recoveryLink }).getByText('Approval failed', { exact: true })).toBeVisible();
    await recoveryLink.click();
    await expect(page.getByRole('button', { name: 'Retry approval', exact: true })).toBeVisible();
    await writeFile(hook, '#!/bin/sh\nexit 0\n');
    await page.getByRole('button', { name: 'Retry approval', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Select REQUIREMENTS', exact: true })).toHaveAttribute('aria-current', 'step');
    await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeEnabled(); expect(turns).toHaveLength(count);
  } finally { await rm(hook, { force: true }); }
});

test('specification cards match the full-width design and keep shared, Dev and Test navigation independent', async ({ page }, info) => {
  test.setTimeout(60000); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  async function remoteSpec(ticketId: string, title: string) { const spec = await app.workspace.createSpec({ ticketId, title, remoteId: 'coupon-center', autoRun: true }); await app.workspace.whenIdle(); return { specId: spec.specId, scope: 'shared' as const }; }
  const pending = await remoteSpec('LIST-1', 'Explain coupon eligibility to shoppers');
  await app.workspace.approve(pending, { stageId: 'spec', expectedRevision: 0 });
  await app.workspace.start(pending, { stageId: 'requirements', expectedRevision: 0 }); await app.workspace.whenIdle();
  const complete = await remoteSpec('LIST-2', 'Validate coupons across the cart experience');
  await app.workspace.approve(complete, { stageId: 'spec', expectedRevision: 0 });
  await app.workspace.start(complete, { stageId: 'requirements', expectedRevision: 0 }); await app.workspace.whenIdle();
  await app.workspace.approve(complete, { stageId: 'requirements', expectedRevision: 0 });
  await app.workspace.createSpec({ ticketId: 'LIST-3', title: 'Improve the coupon empty state' });
  const failed = await remoteSpec('LIST-4', 'Retain coupon selections between visits');
  const hook = join(bare, 'hooks', 'pre-receive'); await writeFile(hook, '#!/bin/sh\nexit 1\n'); await chmod(hook, 0o755);
  try { await expect(app.workspace.approve(failed, { stageId: 'spec', expectedRevision: 0 })).rejects.toThrow(/push failed/i); } finally { await rm(hook, { force: true }); }
  const count = turns.length; await page.goto(url);
  await expect(page.getByText('Shared specifications and repository development, in one place.', { exact: true })).toBeVisible();
  const rows = page.locator('.ws-spec-row');
  await expect(rows.filter({ hasText: 'Validate coupons across the cart experience' }).getByText('Complete', { exact: true })).toBeVisible();
  await expect(rows.filter({ hasText: 'Explain coupon eligibility to shoppers' }).getByText('Pending review', { exact: true })).toBeVisible();
  await expect(rows.filter({ hasText: 'Retain coupon selections between visits' }).getByText('Approval failed', { exact: true })).toBeVisible();
  await expect(rows.filter({ hasText: 'Improve the coupon empty state' }).getByText('Awaiting Start', { exact: true })).toBeVisible();
  for (const width of [2048, 1440, 1024, 390]) {
    await page.setViewportSize({ width, height: 1100 });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.locator('.ws-header')).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const bounds = await page.locator('.ws-board').boundingBox(); expect(bounds!.width).toBeGreaterThan(width - 100);
    await page.screenshot({ path: info.outputPath('spec-list-' + width + '.png'), animations: 'disabled' });
  }
  const ready = rows.filter({ hasText: 'Improve the coupon empty state' });
  await ready.getByRole('link', { name: 'Dev', exact: true }).click(); await expect(page).toHaveURL(/\/dev$/);
  await expect(page.getByText('Select a repository to open its independent development workflow.', { exact: false })).toBeVisible();
  await page.goBack(); await ready.getByRole('link', { name: 'E2E Test', exact: true }).click(); await expect(page.getByRole('heading', { name: 'E2E Test' })).toBeVisible();
  await page.goBack(); await ready.locator('.ws-spec-main').click(); await expect(page.getByRole('navigation', { name: 'Workflow stages' }).getByRole('button')).toHaveCount(2);
  await page.goBack(); await page.getByRole('button', { name: 'Status filter', exact: true }).click(); await page.getByRole('option', { name: 'Failed', exact: true }).click();
  await expect(rows.getByText('Approval failed', { exact: true })).toBeVisible();
  expect(turns).toHaveLength(count); expect(errors).toEqual([]);
});

test('create specification has the designed grid, padded fields and fixed review footer', async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(url);
  await page.getByRole('button', { name: '＋ Create specification', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Create specification', exact: true });
  await expect(dialog).toBeVisible();
  const ticket = dialog.getByLabel('Ticket ID', { exact: true }); const workflow = dialog.getByRole('button', { name: 'Workflow type', exact: true });
  await expect.poll(() => dialog.locator('fieldset').evaluate(element => {
    const ticket = element.querySelector('input')!.getBoundingClientRect();
    const workflow = element.querySelector('[aria-label="Workflow type"]')!.getBoundingClientRect();
    return Math.abs(ticket.y - workflow.y);
  })).toBeLessThan(3);
  const ticketBox = await ticket.boundingBox(); const workflowBox = await workflow.boundingBox(); const dialogBox = await dialog.boundingBox();
  expect(Math.abs(ticketBox!.y - workflowBox!.y)).toBeLessThan(3); expect(workflowBox!.x).toBeGreaterThan(ticketBox!.x);
  expect(ticketBox!.x - dialogBox!.x).toBeGreaterThanOrEqual(24); expect(dialogBox!.width).toBeLessThanOrEqual(630);
  await expect(dialog.getByLabel('Description', { exact: true })).toHaveAttribute('placeholder', 'Start with a short summary, then describe the requirements and acceptance criteria…');
  await expect(dialog.getByRole('button', { name: 'Remote repository', exact: true })).toContainText('local');
  const jiraImport = dialog.getByRole('button', { name: 'Load from Jira', exact: true });
  await expect(jiraImport).toBeVisible();
  await expect(jiraImport).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Execution Agent', exact: true })).toHaveCount(0);
  const importBox = await jiraImport.boundingBox();
  expect(importBox!.x).toBe(ticketBox!.x);
  expect(importBox!.y).toBeGreaterThanOrEqual(ticketBox!.y + ticketBox!.height);
  await page.screenshot({ path: info.outputPath('create-spec-desktop.png') });
  await workflow.focus(); await page.keyboard.press('ArrowDown');
  await expect(dialog.getByRole('listbox', { name: 'Workflow type', exact: true })).toBeVisible();
  for (const name of ['Standard feature', 'Bug fix']) {
    const option = dialog.getByRole('option', { name: name + ' Coming soon', exact: true });
    await expect(option).toBeDisabled();
    await expect(option).toHaveCSS('cursor', 'not-allowed');
  }
  await expect(dialog.getByRole('option', { name: 'Documentation only', exact: true })).toBeFocused();
  await page.screenshot({ path: info.outputPath('documentation-demo-options.png') });
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
  await expect(workflow).toContainText('Documentation only');
  await page.setViewportSize({ width: 390, height: 560 });
  await dialog.locator('.dialog-body').evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(dialog.locator('.dialog-footer')).toBeInViewport();
  const footer = await dialog.locator('.dialog-footer').boundingBox(); const submit = await dialog.getByRole('button', { name: 'Create & Start', exact: true }).boundingBox();
  expect(submit!.y + submit!.height).toBeLessThanOrEqual(footer!.y + footer!.height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('create-spec-mobile.png') });
  await page.keyboard.press('Escape'); await expect(dialog).toHaveCount(0);
});

test('Jira import below Ticket ID uses the default Agent and fills the description', async ({ page }) => {
  let input: unknown;
  await page.route('**/api/integrations/jira', route => route.fulfill({ json: { configured: true, authenticationAvailable: true, profileId: 'fixture' } }));
  await page.route('**/api/integrations/jira/issue', async route => {
    input = route.request().postDataJSON();
    await route.fulfill({ json: { key: 'COUPON-123', summary: 'Validate coupon', description: 'Reject expired coupons.' } });
  });
  await page.goto(url);
  await page.getByRole('button', { name: '＋ Create specification', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Create specification', exact: true });
  await dialog.getByLabel('Ticket ID', { exact: true }).fill('COUPON-123');
  await expect.poll(() => input).toBeTruthy();
  await expect(dialog.getByRole('textbox', { name: 'Description', exact: true })).toHaveValue('Validate coupon\n\nReject expired coupons.');
  expect(input).toEqual({ ticketId: 'COUPON-123', profileId: 'fixture' });
  await expect(dialog.getByRole('button', { name: 'Execution Agent', exact: true })).toHaveCount(0);
});

test('workspace dropdown options keep their selected highlight without dialog button borders', async ({ page }, info) => {
  await page.goto(url);
  await expect(page.locator('select')).toHaveCount(0);
  await page.getByRole('button', { name: '＋ Create specification', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Create specification', exact: true });
  for (const name of ['Remote repository', 'Workflow type']) {
    await dialog.getByRole('button', { name, exact: true }).click();
    const menu = dialog.getByRole('listbox', { name, exact: true });
    const selected = menu.locator('[role=option][aria-selected=true]');
    await expect(selected).toHaveCSS('color', 'rgb(255, 255, 255)');
    await expect(selected).not.toHaveCSS('background-image', 'none');
    for (const option of await menu.getByRole('option').all()) {
      await expect(option).toHaveCSS('border-top-width', '0px');
      await expect(option).toHaveCSS('border-radius', '0px');
    }
    if (name === 'Remote repository') await page.screenshot({ path: info.outputPath('remote-repository-options.png') });
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(dialog).toBeVisible();
  }
});

test('footer Agent dropdown aligns using its rendered width and follows parent scroll', async ({ page }) => {
  await page.goto(url);
  await page.locator('.ws-spec-main').filter({ hasText: 'Local draft' }).click();
  const trigger = page.getByRole('button', { name: 'Execution Agent', exact: true });
  for (const width of [1440, 740]) {
    await page.setViewportSize({ width, height: 900 });
    await trigger.click();
    const menu = page.getByRole('listbox', { name: 'Execution Agent', exact: true });
    await expect(menu).toBeVisible();
    const buttonBox = (await trigger.boundingBox())!;
    const menuBox = (await menu.boundingBox())!;
    const expectedLeft = Math.max(8, Math.min(buttonBox.x, width - menuBox.width - 8));
    expect(Math.abs(menuBox.x - expectedLeft)).toBeLessThanOrEqual(1);
    expect(menuBox.x + menuBox.width).toBeGreaterThan(buttonBox.x);
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(width - 8);
    expect(Math.abs(menuBox.y + menuBox.height + 6 - buttonBox.y)).toBeLessThanOrEqual(1);
    await page.keyboard.press('Escape');
  }
  await trigger.click();
  const menu = page.getByRole('listbox', { name: 'Execution Agent', exact: true });
  const before = (await menu.boundingBox())!;
  await trigger.evaluate(element => { element.style.transition = 'none'; element.style.transform = 'translateY(-20px)'; });
  await page.locator('.ws-main').evaluate(element => element.dispatchEvent(new Event('scroll')));
  await expect.poll(async () => (await menu.boundingBox())!.y).toBeCloseTo(before.y - 20, 0);
  await page.setViewportSize({ width: 1000, height: 900 });
  await expect(menu).toHaveCount(0);
});

test('settings menu matches the prototype and closes when focus moves outside', async ({ page }) => {
  await page.goto(url);
  const toggle = page.getByRole('button', { name: 'Settings', exact: false });
  await toggle.click();

  const menu = page.getByRole('menu', { name: 'Settings', exact: true });
  const agent = menu.getByRole('menuitem', { name: 'Agent settings', exact: true });
  await expect(menu).toBeVisible();
  await expect(agent).toBeFocused();
  await expect(agent).toHaveCSS('border-top-width', '0px');
  await expect(menu).toHaveCSS('width', '220px');
  const icons = toggle.locator('svg'); await expect(icons).toHaveCount(2);
  expect((await icons.first().boundingBox())!.width).toBe(20); expect((await icons.last().boundingBox())!.width).toBe(16);

  await page.getByRole('heading', { name: 'Specifications', exact: true }).click();
  await expect(menu).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
});

test('workspace event bursts merge into one refresh without reloading agent settings', async ({ page }) => {
  let settingsRequests = 0;
  let listRequests = 0;
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && path === '/api/agents/settings') settingsRequests++;
    if (request.method() === 'GET' && path === '/api/workspace/specs') listRequests++;
  });

  await page.goto(url);
  await expect(page.getByRole('heading', { name: 'Specifications', exact: true })).toBeVisible();
  await expect.poll(() => settingsRequests).toBe(1);
  await expect(page.getByText('Local draft', { exact: true })).toBeVisible();
  const initialSettingsRequests = settingsRequests;
  const initialListRequests = listRequests;

  for (let index = 0; index < 20; index++) app.workspace.notify();

  await expect.poll(() => listRequests).toBeGreaterThan(initialListRequests);
  // Observe a full throttle interval to catch delayed duplicate refreshes.
  await page.waitForTimeout(1000);
  expect(listRequests).toBe(initialListRequests + 1);
  await expect.poll(() => settingsRequests).toBe(initialSettingsRequests);
});

test('targeted spec events leave workspace configuration, runner and prompts unchanged', async ({ page }) => {
  const paths: Record<string, number> = {};
  page.on('request', request => { if (request.method() === 'GET') { const path = new URL(request.url()).pathname; paths[path] = (paths[path] ?? 0) + 1; } });
  await page.goto(url + '/prompts');
  await expect(page.getByRole('button', { name: 'Workspace', exact: true })).toContainText('local');
  await expect(page.locator('.ws-prompt-stage')).toHaveCount(8);
  await page.getByRole('button', { name: 'SPEC Blueprint default Shared', exact: true }).click();
  await expect(page.getByRole('region', { name: 'SPEC prompt', exact: true }).locator('pre')).toBeVisible();
  const baseline = { ...paths };
  const specId = (await app.workspace.listSpecs()).find((item: any) => item.metadata.ticketId === 'LOCAL-1').specId;
  for (let index = 0; index < 20; index++) app.workspace.notify({ specId, scope: 'shared' });
  await expect.poll(() => paths['/api/workspace/specs']).toBe((baseline['/api/workspace/specs'] ?? 0) + 1);
  await page.waitForTimeout(1000);
  for (const path of ['/api/workspace/centers', '/api/workspace/repositories', '/api/workspace/runner', '/api/agents/settings', '/api/workspace/centers/local/templates']) expect(paths[path]).toBe(baseline[path]);
});

test('events arriving during an in-flight list refresh produce only one trailing refresh', async ({ page }) => {
  let requests = 0; let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/workspace/specs', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    if (++requests === 2) await held;
    await route.continue();
  });
  try {
    await page.goto(url); await expect(page.getByText('Local draft', { exact: true })).toBeVisible();
    app.workspace.notify(); await expect.poll(() => requests).toBe(2);
    for (let index = 0; index < 20; index++) app.workspace.notify();
    await page.waitForTimeout(700); expect(requests).toBe(2);
    release(); await expect.poll(() => requests).toBe(3);
    await page.waitForTimeout(700); expect(requests).toBe(3);
  } finally { release(); }
});

test('workspace removal confirms above settings, preserves caches and supports cancellation', async ({ page }, info) => {
  await app.workspace.config.addCenter({ name: 'Delete UI workspace', url: 'https://example.com/delete-ui.git', branch: 'main', remoteId: 'delete-ui' });
  const checkout = app.workspace.config.centerCheckout('delete-ui'); await mkdir(checkout, { recursive: true }); app.workspace.notify();
  await page.goto(url); await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('menuitem', { name: 'Remote settings', exact: true }).click();
  const remote = page.getByRole('dialog', { name: 'Remote settings', exact: true });
  await remote.getByRole('button', { name: '＋ Add workspace', exact: true }).click();
  await expect(remote.getByLabel('rootDir', { exact: true })).toHaveValue('/specflow');
  const name = (await remote.getByLabel('Name', { exact: true }).boundingBox())!, urlField = (await remote.getByLabel('GitHub URL', { exact: true }).boundingBox())!;
  expect(Math.abs(name.y - urlField.y)).toBeLessThan(1);
  await page.screenshot({ path: info.outputPath('add-workspace-form.png') });
  await remote.getByRole('button', { name: 'Cancel', exact: true }).click();
  const card = remote.getByRole('region', { name: 'Delete UI workspace', exact: true });
  await card.getByRole('button', { name: 'Remove workspace', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: 'Remove workspace', exact: true });
  await expect(confirm).toBeVisible(); await expect(confirm).toContainText('local drafts, history, caches and development mappings are retained');
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click(); await expect(confirm).toHaveCount(0); await expect(card).toBeVisible();
  await card.getByRole('button', { name: 'Remove workspace', exact: true }).click(); await confirm.getByRole('button', { name: 'Remove workspace', exact: true }).click();
  await expect(confirm).toHaveCount(0); await expect(card).toHaveCount(0); await expect(remote).toBeVisible(); expect(await stat(checkout)).toBeTruthy();
});

test('empty local presets offer Add repo and explain its save destination', async ({ page }, info) => {
  await page.goto(url); await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('menuitem', { name: 'Remote settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Remote settings', exact: true });
  const local = settings.getByRole('region', { name: 'local', exact: true });
  await expect(local.locator('details.ws-repo-presets')).toHaveAttribute('open', ''); await expect(local.getByText('No business repositories in this workspace preset.')).toBeVisible();
  await expect(local.getByRole('button', { name: 'Show coding repositories schema template' })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('empty-business-repositories.png') });
  await local.getByRole('button', { name: '＋ Add repo', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add business repositories', exact: true });
  await expect(dialog).toContainText('Local Git history · no remote push'); await expect(dialog.getByRole('button', { name: 'Save locally', exact: true })).toBeDisabled();
  await dialog.getByLabel('Repository URLs', { exact: true }).fill('https://example.com/team/business.git');
  await expect(dialog.getByRole('button', { name: 'Save locally', exact: true })).toBeEnabled();
  await page.screenshot({ path: info.outputPath('add-business-repo.png') });
  await page.keyboard.press('Escape'); await expect(dialog).toHaveCount(0); await expect(settings).toBeVisible();
});

test('workspace visibility preserves local records, prompt editing navigation and accessible settings', async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await app.workspace.createSpec({ ticketId: 'VISIBLE-1', title: 'Remote visibility record', remoteId: 'coupon-center' });
  await page.goto(url); await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('menuitem', { name: 'Remote settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Remote settings', exact: true });
  await expect(settings.getByRole('heading', { name: 'Workspace', exact: true })).toBeVisible(); await expect(settings.getByText('Root: team', { exact: true })).toBeVisible(); expect((await settings.boundingBox())!.width).toBe(970);
  const center = settings.getByRole('region', { name: 'Coupon center', exact: true });
  await expect(center.locator('.ws-repo-card')).toHaveCount(2); await expect(center.locator('.ws-repo-grid')).toBeVisible();
  await center.locator('summary').focus(); await page.keyboard.press('Enter'); await expect(center.locator('.ws-repo-grid')).toBeHidden();
  await expect(center.locator('summary>button')).toBeHidden();
  await page.keyboard.press('Enter'); await expect(center.locator('.ws-repo-grid')).toBeVisible();
  await expect(center.getByRole('button', { name: '＋ Add repo', exact: true })).toBeVisible();
  const visibility = center.getByRole('switch', { name: 'Show Coupon center in list' }); await visibility.click(); await expect(visibility).not.toBeChecked(); await expect(visibility).toBeEnabled();
  await page.keyboard.press('Escape'); await expect(settings).toHaveCount(0); await expect(page.getByText('Local draft', { exact: true })).toBeVisible(); await expect(page.getByText('Remote visibility record', { exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: 'Prompts', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Prompt templates', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Workspace', exact: true }).click(); await page.getByRole('option', { name: 'Coupon center', exact: true }).click();
  const stages = page.getByRole('region', { name: 'Stage prompt templates', exact: true }); await expect(stages.locator('.ws-prompt-toggle')).toHaveCount(8);
  const specPrompt = stages.getByRole('button', { name: 'SPEC Draft Shared', exact: true }); await specPrompt.focus(); await page.keyboard.press('Enter'); await expect(specPrompt).toHaveAttribute('aria-expanded', 'true');
  await expect(page).toHaveURL(/remoteId=coupon-center.*stage=spec/); await expect(page.getByRole('region', { name: 'SPEC prompt', exact: true }).locator('pre')).toContainText('Coupon business specification preset');
  for (const width of [1440, 1024, 390]) { await page.setViewportSize({ width, height: 1000 }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await page.screenshot({ path: info.outputPath('prompts-' + width + '.png') }); }
  await specPrompt.click(); await expect(specPrompt).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('region', { name: 'SPEC prompt', exact: true })).toBeHidden();
  await specPrompt.click(); await page.reload();
  await expect(page.getByRole('region', { name: 'SPEC prompt', exact: true }).locator('pre')).toContainText('Coupon business specification preset');
  await expect(page.getByRole('button', { name: 'Edit template', exact: true })).toBeVisible(); await expect(page.getByRole('button', { name: 'Reset to default', exact: true })).toBeEnabled(); await expect(page.getByRole('button', { name: /Mark curated|Generate/ })).toHaveCount(0); await expect(page.locator('textarea')).toHaveCount(0);
  await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('menuitem', { name: 'Agent settings', exact: true }).click(); await expect(page.getByLabel('User default')).toBeVisible(); await page.keyboard.press('Escape'); await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('menuitem', { name: 'Remote settings', exact: true }).click(); await page.getByRole('button', { name: '＋ Add workspace', exact: true }).click(); await expect(page.getByLabel('rootDir', { exact: true })).toHaveValue('/specflow'); await page.keyboard.press('Escape');
});

async function openRepositoryDialog(page: import('@playwright/test').Page) {
  await page.goto(url);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Remote settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Remote settings', exact: true });
  const card = settings.getByRole('region', { name: 'Coupon center', exact: true });
  await card.getByRole('button', { name: '＋ Add repo', exact: true }).click();
  return page.getByRole('dialog', { name: 'Add business repositories', exact: true });
}

test('Dashboard adds a batch with URL-derived names in one publication and preserves draft and staged files', async ({ page }, info) => {
  const checkout = app.workspace.config.centerCheckout('coupon-center');
  await writeFile(join(checkout, 'README.md'), 'local staged file'); git(checkout, 'add', 'README.md');
  await writeFile(join(checkout, 'private-draft.txt'), 'retain local draft');
  const dialog = await openRepositoryDialog(page);
  const billing = (await seed('billing')).remote, orders = (await seed('orders')).remote;
  await dialog.getByLabel('Repository URLs', { exact: true }).fill(billing + '\n' + orders);
  await expect(dialog).toContainText('2 repositories to add');
  await expect(dialog.getByLabel('Repository name', { exact: true })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('batch-repositories.png') });
  const before = git(bare, 'rev-parse', 'main');
  await expect(dialog).toContainText('team/coding-repositories.json');
  await dialog.getByRole('button', { name: 'Save to workspace', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: 'Remote settings', exact: true }).getByRole('heading', { name: 'billing', exact: true })).toBeVisible();
  const presets = JSON.parse(git(bare, 'show', 'main:team/coding-repositories.json'));
  expect(presets.repositories.map((repo: any) => repo.name)).toEqual(['coupon-api', 'storefront', 'billing', 'orders']);
  expect(git(bare, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'main')).toBe('team/coding-repositories.json');
  expect(git(bare, 'rev-list', '--count', before + '..main')).toBe('1');
  expect(git(checkout, 'show', ':README.md')).toBe('local staged file');
  expect(await readFile(join(checkout, 'private-draft.txt'), 'utf8')).toBe('retain local draft');
});

test('local batch addition validates URLs and preserves the remote preset', async ({ page }) => {
  await page.goto(url); await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('menuitem', { name: 'Remote settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Remote settings', exact: true });
  await settings.getByRole('region', { name: 'local', exact: true }).getByRole('button', { name: '＋ Add repo', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add business repositories', exact: true });
  const urls = dialog.getByLabel('Repository URLs', { exact: true });
  await urls.fill('https://example.com/team/app.git\ngit@example.com:team/app.git');
  await expect(dialog.getByRole('alert')).toContainText('Duplicate');
  await expect(dialog.getByRole('button', { name: 'Save locally', exact: true })).toBeDisabled();
  await urls.fill('https://example.com/team/app.git\ninvalid URL');
  await expect(dialog.getByRole('alert')).toContainText('Line 2');
  const first = (await seed('local-business')).remote, second = (await seed('local-web')).remote;
  await urls.fill(first + '\n\n' + second);
  await expect(dialog).toContainText('2 repositories to add');
  const remoteHead = git(bare, 'rev-parse', 'main');
  await dialog.getByRole('button', { name: 'Save locally', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect((await app.workspace.repositoryPresets('local')).repositories.map((repo: any) => repo.name)).toEqual(['local-business', 'local-web']);
  // Later scenarios execute local workflows against these registered repositories.
  // Local preset saves register URLs; prepare the read-only caches explicitly.
  for (const repo of await app.workspace.repositories()) if (repo.sources.includes('local')) await app.workspace.updateCodingCache(repo.repoId);
  expect(git(bare, 'rev-parse', 'main')).toBe(remoteHead);
});

test('failed preset publication survives dialog reopen, blocks removal and retries the frozen request', async ({ page }) => {
  const hook = join(bare, 'hooks/pre-receive'); await writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  try {
    let dialog = await openRepositoryDialog(page);
    await dialog.getByLabel('Repository URLs', { exact: true }).fill((await seed('retry')).remote);
    await dialog.getByRole('button', { name: 'Save to workspace', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'Retry save', exact: true })).toBeEnabled();
    await expect(dialog.getByLabel('Repository URLs', { exact: true })).toBeDisabled();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    const card = page.getByRole('dialog', { name: 'Remote settings', exact: true }).getByRole('region', { name: 'Coupon center', exact: true });
    await card.getByRole('button', { name: 'Remove workspace', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: 'Remove workspace', exact: true });
    await confirm.getByRole('button', { name: 'Remove workspace', exact: true }).click();
    await expect(confirm.getByRole('alert')).toContainText(/pending/i);
    await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
    await card.getByRole('button', { name: '＋ Add repo', exact: true }).click();
    dialog = page.getByRole('dialog', { name: 'Add business repositories', exact: true });
    await expect(dialog.getByLabel('Repository URLs', { exact: true })).toHaveValue(join(home, 'retry.git'));
    await rm(hook); await dialog.getByRole('button', { name: 'Retry save', exact: true }).click();
    await expect(dialog).toHaveCount(0); expect((await app.workspace.repositoryPresets('coupon-center')).pending).toBeNull();
  } finally { await rm(hook, { force: true }); }
});

test('lost successful save response keeps the request identity and does not publish twice', async ({ page }) => {
  const requests: any[] = []; let first = true;
  await page.route('**/api/workspace/centers/coupon-center/repositories', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    requests.push(route.request().postDataJSON());
    const response = await route.fetch();
    if (first) { first = false; await route.abort('failed'); } else await route.fulfill({ response });
  });
  const dialog = await openRepositoryDialog(page);
  await dialog.getByLabel('Repository URLs', { exact: true }).fill((await seed('lost-response')).remote);
  await dialog.getByRole('button', { name: 'Save to workspace', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Retry save', exact: true })).toBeEnabled();
  const head = git(bare, 'rev-parse', 'main');
  await dialog.getByRole('button', { name: 'Retry save', exact: true }).click(); await expect(dialog).toHaveCount(0);
  expect(requests).toHaveLength(2); expect(requests[0].requestId).toBe(requests[1].requestId); expect(git(bare, 'rev-parse', 'main')).toBe(head);
});

test('late preset snapshot preserves typed fields and duplicate normalized repositories are rejected', async ({ page }) => {
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/workspace/centers/coupon-center/repositories', async route => { if (route.request().method() === 'GET') await held; await route.continue(); });
  try {
    const dialog = await openRepositoryDialog(page);
    await dialog.getByLabel('Repository URLs', { exact: true }).fill(join(home, 'billing.git') + '/');
    await expect(dialog.getByRole('button', { name: 'Save to workspace', exact: true })).toBeDisabled();
    release(); await expect(dialog.getByRole('button', { name: 'Save to workspace', exact: true })).toBeEnabled();
    await expect(dialog.getByLabel('Repository URLs', { exact: true })).toHaveValue(join(home, 'billing.git') + '/');
    await dialog.getByRole('button', { name: 'Save to workspace', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText(/already/i); await expect(dialog.getByLabel('Repository URLs', { exact: true })).toBeEnabled();
  } finally { release(); }
});

test('concurrent preset edit requires reloading before a new reviewed save', async ({ page }) => {
  const dialog = await openRepositoryDialog(page);
  await dialog.getByLabel('Repository URLs', { exact: true }).fill((await seed('after-conflict')).remote);
  await expect(dialog.getByRole('button', { name: 'Save to workspace', exact: true })).toBeEnabled();
  const writer = join(home, 'concurrent-preset-writer'); git(home, 'clone', bare, writer);
  const path = join(writer, 'team/coding-repositories.json'); const config = JSON.parse(await readFile(path, 'utf8'));
  config.repositories.push({ name: 'Teammate repo', url: (await seed('teammate')).remote });
  await writeFile(path, JSON.stringify(config)); git(writer, 'add', 'team/coding-repositories.json'); git(writer, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'Teammate preset'); git(writer, 'push', 'origin', 'main');
  await dialog.getByRole('button', { name: 'Save to workspace', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText(/changed/i);
  await dialog.getByRole('button', { name: 'Sync and reload', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Save to workspace', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Save to workspace', exact: true }).click(); await expect(dialog).toHaveCount(0);
  const saved = JSON.parse(git(bare, 'show', 'main:team/coding-repositories.json'));
  expect(saved.repositories.map((repo: any) => repo.name)).toContain('Teammate repo'); expect(saved.repositories.map((repo: any) => repo.name)).toContain('after-conflict');
});

test('removing and re-adding the same workspace restores its original draft and identity', async ({ page }) => {
  await app.workspace.addCenter({ name: 'Restore center', url: bare, branch: 'main', rootDir: 'restore-test', remoteId: 'restore-center' });
  const metadata = await app.workspace.createSpec({ ticketId: 'RESTORE-1', title: 'Unpublished draft to retain', remoteId: 'restore-center' });
  const target = { specId: metadata.specId, scope: 'shared' as const };
  const store = await app.workspace.centers.getStore('restore-center'); await store.writeArtifact(target, 'spec.md', 'Unpublished local content');
  await page.goto(url); await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('menuitem', { name: 'Remote settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Remote settings', exact: true }), card = settings.getByRole('region', { name: 'Restore center', exact: true });
  await card.getByRole('button', { name: 'Remove workspace', exact: true }).click();
  await page.getByRole('dialog', { name: 'Remove workspace', exact: true }).getByRole('button', { name: 'Remove workspace', exact: true }).click();
  await expect(card).toHaveCount(0);
  await settings.getByRole('button', { name: '＋ Add workspace', exact: true }).click();
  await settings.getByLabel('Name', { exact: true }).fill('Coupon restored'); await settings.getByLabel('GitHub URL', { exact: true }).fill(bare);
  await settings.getByLabel('Branch', { exact: true }).fill('main'); await settings.getByLabel('rootDir', { exact: true }).fill('/restore-test');
  await settings.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(settings.getByRole('region', { name: 'Coupon restored', exact: true })).toBeVisible();
  expect((await app.workspace.listCenters()).find((center: any) => center.name === 'Coupon restored').remoteId).toBe('restore-center');
  expect(await store.readArtifact(target, 'spec.md')).toBe('Unpublished local content'); expect((await app.workspace.getSpec(metadata.specId)).metadata.title).toBe('Unpublished draft to retain');
});

test('stage page scrolls above the document while keeping stage navigation and review controls visible', async ({ page }, info) => {
  const metadata = await app.workspace.createSpec({ ticketId: 'SCROLL-1', title: 'Long document', autoRun: true }); await app.workspace.whenIdle();
  await page.setViewportSize({ width: 1440, height: 900 }); await page.goto(url + '/specs/' + metadata.specId);
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
  const timeline = (await page.locator('.ws-timeline').boundingBox())!, content = (await page.locator('.ws-stage-content').boundingBox())!;
  expect(content.y).toBeCloseTo(timeline.y + timeline.height, 0);
  await page.screenshot({ path: info.outputPath('joined-stage-card.png') });
  await page.evaluate(() => window.scrollTo(0, 850));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(500);
  expect((await page.locator('.ws-header').boundingBox())!.y).toBeLessThan(0);
  expect((await page.locator('.ws-timeline').boundingBox())!.y).toBeGreaterThanOrEqual(8);
  expect((await page.locator('.ws-timeline').boundingBox())!.y).toBeLessThanOrEqual(14);
  await expect(page.locator('.ws-foot')).toBeInViewport();
  expect(await page.locator('.ws-stage-content').evaluate(element => element.scrollTop)).toBe(0);
});

test('late approval completion does not change a later stage selection', async ({ page }) => {
  const metadata = await app.workspace.createSpec({ ticketId: 'NAV-1', title: 'Preserve selection', autoRun: true }); await app.workspace.whenIdle();
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/workspace/specs/' + metadata.specId + '/shared/approve', async route => { const response = await route.fetch(); await held; await route.fulfill({ response }); });
  try {
    await page.goto(url + '/specs/' + metadata.specId); await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Approving…', exact: true })).toBeVisible();
    await expect(page.locator('.ws-approval-status').getByText('Non-English drafts need to be translated for the archive. This may take some time.', { exact: true })).toBeVisible();
    await expect(page.locator('.ws-foot')).not.toContainText('Non-English drafts need to be translated');
    await page.getByRole('button', { name: 'Select SPEC', exact: true }).click();
    release(); await expect(page.getByRole('button', { name: 'Select REQUIREMENTS', exact: true })).toHaveAttribute('aria-current', 'step');
    await expect(page).toHaveURL(/stage=spec/); await expect(page.getByRole('button', { name: 'Select SPEC', exact: true })).toHaveAttribute('aria-pressed', 'true');
  } finally { release(); }
});

test('approval rejects content changed after it was displayed', async ({ page }) => {
  const metadata = await app.workspace.createSpec({ ticketId: 'DIGEST-1', title: 'Review exact content', autoRun: true }); await app.workspace.whenIdle();
  const target = { specId: metadata.specId, scope: 'shared' as const };
  await page.goto(url + '/specs/' + metadata.specId);
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeEnabled();
  const store = await app.workspace.centers.getStore('local');
  // Change the bytes after the user clicks, before the server validates the reviewed snapshot.
  // A file watcher cannot refresh the displayed digest in the middle of this request.
  await page.route('**/api/workspace/specs/' + metadata.specId + '/shared/approve', async route => {
    await store.writeArtifact(target, 'spec.md', '# Content changed after review');
    await route.continue();
  });
  const response = page.waitForResponse(r => r.url().endsWith('/shared/approve') && r.request().method() === 'POST');
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  expect((await response).status()).toBe(400);
  const current = await app.workspace.getFlow(target);
  expect(current.currentStage.id).toBe('spec'); expect(current.currentStage.gate.status).toBe('pending_review');
});

test('lost Start response and replay execute the reviewed phase only once', async ({ page }) => {
  const metadata = await app.workspace.createSpec({ ticketId: 'START-RETRY-1', title: 'Start acknowledgement recovery' });
  const path = '/api/workspace/specs/' + metadata.specId + '/shared/start';
  let input: any;
  await page.route('**' + path, async route => { input = route.request().postDataJSON(); await route.fetch(); await route.abort('failed'); });
  const count = turns.length; await page.goto(url + '/specs/' + metadata.specId);
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeEnabled();
  expect(input.requestId).toBeTruthy(); expect(input.expectedPhase).toBe('artifact');
  const retry = await page.request.post(url + path, { data: input });
  expect(retry.ok()).toBe(true); await app.workspace.whenIdle(); expect(turns).toHaveLength(count + 1);
});

test('Documentation only stops after the first three stages across two repositories', async ({ page }, info) => {
  test.setTimeout(60000);
  // Preset-management cases add deliberately unreachable URLs to Coupon center.
  // Generation needs its own catalog containing only the two real fixture repos.
  const center = await seed('documentation-center');
  await writeFile(join(center.source, 'coding-repositories.json'), JSON.stringify({ schemaVersion: 1, repositories: [{ name: 'coupon-api', url: join(home, 'coupon-api.git') }, { name: 'storefront', url: join(home, 'storefront.git') }] }));
  git(center.source, 'add', 'coding-repositories.json');
  git(center.source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'Documentation presets');
  git(center.source, 'push', center.remote, 'main');
  await app.workspace.addCenter({ name: 'Documentation center', url: center.remote, branch: 'main', rootDir: '.', remoteId: 'documentation-center' });
  const before = turns.length;
  await page.goto(url);
  await page.getByRole('button', { name: '＋ Create specification', exact: true }).click();
  await page.getByLabel('Ticket ID', { exact: true }).fill('DOC-3');
  await page.getByLabel('Description', { exact: true }).fill('Design the coupon contract without implementing it');
  await page.getByRole('button', { name: 'Workflow type', exact: true }).click();
  await page.getByRole('option', { name: 'Documentation only', exact: true }).click();
  await expect(page.getByText('SPEC → REQUIREMENTS → DESIGN. Ends after design approval; no code implementation.')).toBeVisible();
  await page.getByRole('button', { name: 'Remote repository', exact: true }).click();
  await page.getByRole('option', { name: 'Documentation center', exact: true }).click();
  await page.getByRole('button', { name: 'Create & Start', exact: true }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Select REQUIREMENTS', exact: true })).toHaveAttribute('aria-current', 'step');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Open Design', exact: true })).toBeVisible();
  const spec = (await app.workspace.listSpecs()).find((item: any) => item.metadata.ticketId === 'DOC-3');
  for (const [repoId, path] of [[backendId, backendPath], [frontendId, frontendPath]]) {
    await app.workspace.setMapping(repoId, path);
    await app.workspace.ensureDev(spec.specId, repoId);
  }
  for (const [index, repoId] of [backendId, frontendId].entries()) {
    await page.goto(url + '/specs/' + spec.specId + '/dev/' + repoId);
    const timeline = page.getByRole('navigation', { name: 'Workflow stages' });
    await expect(timeline.getByRole('button')).toHaveCount(1);
    await expect(timeline.getByRole('button', { name: 'Select DESIGN', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByText('Documentation complete for this repository.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start implementation', exact: true })).toHaveCount(0);
    await page.reload();
    await expect(page.getByText('Documentation complete for this repository.')).toBeVisible();
    const row = (await app.workspace.listSpecs()).find((item: any) => item.specId === spec.specId);
    expect(row.devCompleted).toBe(index + 1); expect(row.devTotal).toBe(2);
    const rejected = await page.request.post(url + '/api/workspace/specs/' + spec.specId + '/dev/' + repoId + '/start', { data: { stageId: 'develop', expectedRevision: 0, expectedPhase: 'plan', requestId: 'forbidden-' + repoId } });
    expect(rejected.status()).toBe(400);
  }
  expect(turns.slice(before).map(turn => turn.stage)).toEqual(['spec', 'requirements', 'design', 'design']);
  await page.screenshot({ path: info.outputPath('documentation-design-complete.png') });
  await page.goto(url);
  const row = page.locator('.ws-spec-row').filter({ hasText: 'DOC-3' });
  await expect(row.getByRole('link', { name: 'Design', exact: true })).toBeVisible();
  await expect(row.getByRole('link', { name: 'E2E Test', exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('documentation-test-entry.png') });
  await row.getByRole('link', { name: 'E2E Test', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'E2E Test', exact: true })).toBeVisible();
  await expect(page.locator('.ws-breadcrumb')).toContainText('DOC-3');
});

test('requirements impact stays readable beside long paths at desktop and mobile widths', async ({ page }, info) => {
  const metadata = await app.workspace.createSpec({ ticketId: 'IMPACT-1', title: 'Long affected paths', autoRun: true }); await app.workspace.whenIdle();
  const target = { specId: metadata.specId, scope: 'shared' as const };
  await app.workspace.approve(target, { stageId: 'spec', expectedRevision: 0 });
  await app.workspace.start(target, { stageId: 'requirements', expectedRevision: 0 }); await app.workspace.whenIdle();
  const store = await app.workspace.centers.getStore('local');
  const path = 'sample-platform:sample-provider-contract-tests/web/testsrc/org/example/platform/integration/contracts/provider/contractvalidation/ProviderContractCompatibilityTest.java';
  const impact = 'Verify the provider contract, environment-specific status and reconciliation behavior. ' + 'AReallyLongUnbrokenContractIdentifier'.repeat(6) + ' End of complete impact.';
  await store.writeArtifact(target, 'requirements.md', '# Requirements\n\n## Impact analysis\n\n| File | Impact |\n| --- | --- |\n| `' + path + '` | ' + impact + ' |\n');
  await page.goto(url + '/specs/' + metadata.specId);
  const table = page.getByRole('table').filter({ has: page.getByRole('columnheader', { name: 'Impact', exact: true }) });
  const cell = table.getByRole('cell', { name: impact, exact: true });
  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: 900 });
    // A queued workspace event can replace the artifact DOM during scrolling.
    await expect(async () => {
      await expect(cell).toHaveText(impact);
      await table.scrollIntoViewIfNeeded();
      await expect(cell).toBeInViewport();
    }).toPass({ timeout: 5000 });
    await expect(cell).toHaveText(impact);
    const bounds = await table.evaluate(element => { const table = element as HTMLElement, parent = table.parentElement!; const impact = table.querySelector('tbody tr:last-child td:last-child') as HTMLElement; return { tableWidth: table.getBoundingClientRect().width, parentWidth: parent.clientWidth, impactWidth: impact.getBoundingClientRect().width, overflow: impact.scrollWidth - impact.clientWidth, pageOverflow: document.documentElement.scrollWidth - window.innerWidth }; });
    expect(bounds.tableWidth).toBeLessThanOrEqual(bounds.parentWidth + 2);
    expect(bounds.impactWidth).toBeGreaterThanOrEqual(bounds.tableWidth * 0.35);
    expect(bounds.overflow).toBeLessThanOrEqual(1); expect(bounds.pageOverflow).toBeLessThanOrEqual(1);
    await expect(table.getByText(path, { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath('impact-' + width + '.png') });
  }
  await expect(page.getByRole('heading', { name: 'Impact analysis', exact: true })).toBeVisible();
});

test('Stop execution preserves an interrupted state when a late executor returns', async ({ page }) => {
  const metadata = await app.workspace.createSpec({ ticketId: 'STOP-1', title: 'Stop running generation' });
  let release!: () => void; heldExecution = { specId: metadata.specId, wait: new Promise<void>(resolve => { release = resolve; }) };
  try {
    await page.goto(url + '/specs/' + metadata.specId); await page.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Stop execution', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Stop execution', exact: true }).click();
    await expect(page.locator('.ws-execution')).toContainText('interrupted');
    release(); await app.workspace.whenIdle();
    const current = await app.workspace.getFlow({ specId: metadata.specId, scope: 'shared' });
    expect(current.execution.status).toBe('interrupted'); expect(current.currentStage.artifact).toBeUndefined();
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
  } finally { release(); heldExecution = undefined; await app.workspace.whenIdle(); }
});


test('live execution progress streams without reloading the artifact and survives reload until completion', async ({ page }, info) => {
  test.setTimeout(45000);
  const { FileWatcher } = await import('../dist/core/file-watcher.js');
  const watcher = new FileWatcher(app);
  const pendingReads = new Set<unknown>();
  let lastReadAt = Date.now();
  page.on('request', request => {
    if (request.method() === 'GET' && request.url().includes('/api/workspace/')) { pendingReads.add(request); lastReadAt = Date.now(); }
  });
  const readFinished = (request: unknown) => { if (pendingReads.delete(request)) lastReadAt = Date.now(); };
  page.on('requestfinished', readFinished); page.on('requestfailed', readFinished);
  const metadata = await app.workspace.createSpec({ ticketId: 'PROGRESS-1', title: 'Streaming public progress' });
  await page.goto(url + '/specs/' + metadata.specId);
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
  let release!: () => void;
  heldExecution = { specId: metadata.specId, wait: new Promise<void>(resolve => { release = resolve; }) };
  try {
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await expect.poll(() => !!heldExecution?.turn).toBe(true);
    const turn = heldExecution!.turn!;
    await expect(page.locator('.ws-foot')).toContainText('Agent execution is in progress');
    await expect(page.locator('.ws-foot')).not.toContainText('awaiting Start');
    await page.getByRole('button', { name: 'Select SPEC', exact: true }).click();
    await expect(page.locator('.ws-document .md-body')).toContainText('Coupon validation');
    await watcher.start();
    // Let Start's legitimate list/flow refresh and its 500 ms trailing debounce settle.
    // A visible old artifact alone does not mean that lifecycle refresh has finished.
    await expect.poll(() => pendingReads.size === 0 && Date.now() - lastReadAt > 750).toBe(true);
    await page.locator('.ws-document .md-body').evaluate(element => element.setAttribute('data-retained', 'yes'));
    const requests: string[] = [];
    page.on('request', request => { if (request.method() === 'GET' && (request.url().includes('/artifact') || /\/api\/workspace\/specs$/.test(request.url()))) requests.push(request.url()); });
    await page.evaluate(() => window.scrollTo(0, 700));
    const scroll = await page.evaluate(() => window.scrollY);
    turn.onProgress({ type: 'activity', activity: 'reading' });
    turn.onProgress({ type: 'message', text: 'Checking the shared coupon contract before defining requirements.' });
    turn.onProgress({ type: 'output', characters: 1234 });
    const card = page.getByRole('region', { name: 'Execution progress' });
    await expect(card.locator('.ws-progress-latest')).toContainText('Checking the shared coupon contract');
    await expect(card).toContainText('1,234 characters');
    expect(requests).toEqual([]);
    await expect(page.locator('.ws-document .md-body')).toHaveAttribute('data-retained', 'yes');
    expect(await page.evaluate(() => window.scrollY)).toBe(scroll);
    await card.getByRole('button', { name: /Show recent updates/ }).click();
    await expect(card.locator('.ws-progress-history')).toBeVisible();
    for (let index = 1; index <= 7; index++) turn.onProgress({ type: 'message', text: 'Public update ' + index + ': ' + 'CompatibleContract'.repeat(25) });
    await expect(card.locator('.ws-progress-latest')).toContainText('Public update 7');
    await expect(card.locator('.ws-progress-history li')).toHaveCount(5);
    await expect(card.getByRole('button', { name: /Hide recent updates/ })).toHaveAttribute('aria-expanded', 'true');
    await page.reload();
    await expect(card.locator('.ws-progress-latest')).toContainText('Public update 7');
    await page.getByRole('button', { name: 'Execution details', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Execution details' })).toContainText(turn.cwd);
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 390, height: 900 });
    await card.getByRole('button', { name: /Show recent updates/ }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath('streaming-progress-390.png') });
    release(); await app.workspace.whenIdle();
    await expect(card).toContainText('Ready for review');
    await expect(card.getByRole('button', { name: /Hide recent updates/ })).toHaveAttribute('aria-expanded', 'true');
    await expect(card.locator('.ws-progress-latest')).toContainText('Public update 7');
    const elapsed = await card.getByTestId('execution-elapsed').textContent();
    await page.clock.install(); await page.clock.fastForward(65000);
    await expect(card.getByTestId('execution-elapsed')).toHaveText(elapsed!);
    await expect(card).not.toContainText('No recent activity');
  } finally { await watcher.stop(); release(); heldExecution = undefined; await app.workspace.whenIdle(); }
});

test('failed and stopped execution retain progress and reject old run messages on retry', async ({ page }) => {
  test.setTimeout(45000);
  const metadata = await app.workspace.createSpec({ ticketId: 'PROGRESS-2', title: 'Recover streaming execution' });
  let release!: () => void;
  heldExecution = { specId: metadata.specId, failure: 'Fixture execution failed', wait: new Promise<void>(resolve => { release = resolve; }) };
  try {
    await page.goto(url + '/specs/' + metadata.specId);
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await expect.poll(() => !!heldExecution?.turn).toBe(true);
    const oldTurn = heldExecution!.turn!;
    oldTurn.onProgress({ type: 'message', text: 'Progress before connection failure.' });
    const card = page.getByRole('region', { name: 'Execution progress' });
    await expect(card.locator('.ws-progress-latest')).toContainText('Progress before connection failure.');
    release(); await app.workspace.whenIdle();
    await expect(card).toContainText('Execution failed');
    await expect(card.locator('.ws-progress-latest')).toContainText('Progress before connection failure.');
    heldExecution = { specId: metadata.specId, wait: new Promise<void>(resolve => { release = resolve; }) };
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await expect.poll(() => !!heldExecution?.turn).toBe(true);
    await expect(card).not.toContainText('Progress before connection failure.');
    oldTurn.onProgress({ type: 'message', text: 'STALE OLD RUN' });
    heldExecution!.turn!.onProgress({ type: 'message', text: 'New run checks the implementation contract.' });
    await expect(card.locator('.ws-progress-latest')).toContainText('New run checks the implementation contract.');
    await expect(card).not.toContainText('STALE OLD RUN');
    await card.getByRole('button', { name: 'Stop execution', exact: true }).click();
    await expect(card).toContainText('Execution stopped');
    heldExecution!.turn!.onProgress({ type: 'message', text: 'STALE STOPPED RUN' });
    release(); await app.workspace.whenIdle();
    await expect(card.locator('.ws-progress-latest')).toContainText('New run checks the implementation contract.');
    await expect(card).not.toContainText('STALE STOPPED RUN');
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
    await page.reload();
    await expect(card.locator('.ws-progress-latest')).toContainText('New run checks the implementation contract.');
  } finally { release(); heldExecution = undefined; await app.workspace.whenIdle(); }
});

test('workspace inline comments select, edit, remove and submit exact quoted feedback with Revise', async ({ page }) => {
  test.setTimeout(45000);
  const metadata = await app.workspace.createSpec({ ticketId: 'INLINE-1', title: 'Inline review' });
  const target = { specId: metadata.specId, scope: 'shared' as const };
  await app.workspace.start(target, { stageId: 'spec', expectedRevision: 0 }); await app.workspace.whenIdle();
  const store = (await app.workspace.centers.findSpec(metadata.specId)).store;
  await store.writeArtifact(target, 'spec.md', ['# Contract', '', 'Repeated phrase and **bold contract**.', '', 'Repeated phrase and **bold contract**.', '', 'Another paragraph with a [reference](https://example.com).'].join(String.fromCharCode(10)));
  await page.goto(url + '/specs/' + metadata.specId);
  const body = page.locator('.ws-annotatable .md-body');
  await expect(body).toContainText('bold contract');
  await selectForComment(body.locator('p').nth(1));
  const editor = page.getByRole('dialog', { name: 'Add comment', exact: true });
  await expect(editor.locator('blockquote')).toHaveText('Repeated phrase and bold contract.');
  await editor.getByRole('textbox', { name: 'Comment', exact: true }).fill('Keep this scoped to the selected installation.');
  const refreshed = page.waitForResponse(response => response.url().includes('/' + metadata.specId + '/shared/artifact'));
  app.workspace.notify(target); await refreshed;
  await expect(editor.getByRole('textbox', { name: 'Comment', exact: true })).toHaveValue('Keep this scoped to the selected installation.');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  const list = page.getByRole('region', { name: 'Inline comments' });
  await expect(list).toContainText('Keep this scoped');
  expect(await page.evaluate(() => { const ranges = Array.from(CSS.highlights.get('specflow-comments') ?? []); return ranges.length === 1 && (ranges[0] as Range).startContainer.parentElement?.closest('p') === document.querySelectorAll('.ws-annotatable .md-body p')[1]; })).toBe(true);
  // Clicking the highlighted quote opens edit, including selections across strong/link nodes.
  await body.locator('p').nth(1).locator('strong').click();
  const edit = page.getByRole('dialog', { name: 'Edit comment', exact: true });
  await edit.getByRole('textbox', { name: 'Comment', exact: true }).fill('Use the selected installation only.');
  await edit.getByRole('button', { name: 'Save', exact: true }).click();
  await selectForComment(body.locator('p').nth(2));
  await editor.getByRole('textbox', { name: 'Comment', exact: true }).fill('Temporary note');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await list.getByRole('button', { name: 'Remove comment 2', exact: true }).click();
  await expect(list).not.toContainText('Temporary note');
  const before = turns.length;
  await page.getByRole('button', { name: 'Revise', exact: true }).click();
  const revise = page.locator('.ws-foot-revising');
  await expect(revise).toContainText('Use the selected installation only.');
  await expect(revise.getByRole('button', { name: 'Request revision', exact: true })).toBeEnabled();
  await revise.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(turns.length).toBe(before);
  let release!: () => void;
  heldExecution = { specId: metadata.specId, wait: new Promise<void>(resolve => { release = resolve; }) };
  try {
    await page.getByRole('button', { name: 'Revise', exact: true }).click();
    const request = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/shared/revise'));
    await revise.getByRole('button', { name: 'Request revision', exact: true }).click();
    const input = (await request).postDataJSON();
    expect(input.expectedRevision).toBe(0); expect(input.expectedDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(input.comment).toContain('Repeated phrase and bold contract.');
    expect(input.comment).toContain('Use the selected installation only.');
    expect(input.comment).not.toContain('Temporary note');
    await expect.poll(() => heldExecution?.turn?.prompt ?? '').toContain('Use the selected installation only.');
    await expect(list).toHaveCount(0);
  } finally { release(); heldExecution = undefined; await app.workspace.whenIdle(); }
});

test('workspace inline comments survive failed submission and reject changed content or another stage', async ({ page }, info) => {
  test.setTimeout(45000);
  const metadata = await app.workspace.createSpec({ ticketId: 'INLINE-SCOPE', title: 'Scoped comments' });
  const target = { specId: metadata.specId, scope: 'shared' as const };
  await app.workspace.start(target, { stageId: 'spec', expectedRevision: 0 }); await app.workspace.whenIdle();
  const store = (await app.workspace.centers.findSpec(metadata.specId)).store;
  await store.writeArtifact(target, 'spec.md', ['# Review', '', 'First paragraph with **emphasis**.', '', 'Second paragraph with a [contract](https://example.com).'].join(String.fromCharCode(10)));
  await page.goto(url + '/specs/' + metadata.specId);
  const body = page.locator('.ws-annotatable .md-body');
  await expect(body).toContainText('First paragraph');
  await body.evaluate(root => {
    const paragraphs = root.querySelectorAll('p'); const range = document.createRange();
    range.setStart(paragraphs[0].firstChild!, 0); range.setEndAfter(paragraphs[1].lastChild!);
    const selected = window.getSelection()!; selected.removeAllRanges(); selected.addRange(range);
    root.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  const editor = page.getByRole('dialog', { name: 'Add comment', exact: true });
  await expect(editor.locator('blockquote')).toContainText('First paragraph');
  await expect(editor.locator('blockquote')).toContainText('Second paragraph');
  await editor.getByRole('textbox', { name: 'Comment', exact: true }).fill('Keep the original contract.');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(body.locator('p')).toHaveCount(2);
  await expect(body.locator('strong')).toHaveText('emphasis');
  await expect(body.locator('a')).toHaveAttribute('href', 'https://example.com');
  await page.getByRole('button', { name: 'Revise', exact: true }).click();
  const revise = page.locator('.ws-foot-revising');
  await page.route('**/shared/revise', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Temporary submission failure' }) }), { times: 1 });
  await revise.getByRole('button', { name: 'Request revision', exact: true }).click();
  await expect(revise).toContainText('Temporary submission failure');
  await expect(revise).toContainText('Keep the original contract.');
  await expect(revise.getByRole('button', { name: 'Request revision', exact: true })).toBeEnabled();
  // An external edit at the SAME stage revision changes the reviewed digest.
  await store.writeArtifact(target, 'spec.md', '# Changed content'); app.workspace.notify(target);
  await expect(revise).toContainText('Content changed');
  await expect(revise.getByRole('button', { name: 'Request revision', exact: true })).toBeDisabled();
  await expect(revise).not.toContainText('Keep the original contract.');
  await revise.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(body).toContainText('Changed content');
  await selectForComment(body.locator('h1'));
  await editor.getByRole('textbox', { name: 'Comment', exact: true }).fill('This is only for SPEC.');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Select REQUIREMENTS', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Inline comments' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Select SPEC', exact: true }).click();
  await expect(body).toContainText('Changed content');
  await expect(page.getByRole('region', { name: 'Inline comments' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  const criterion = page.locator('.ws-annotatable .md-body p').filter({ hasText: 'Return the discount amount' }).first();
  await expect(criterion).toContainText('Return the discount amount');
  await selectForComment(criterion);
  await editor.getByRole('textbox', { name: 'Comment', exact: true }).fill('Explain the validation boundary.');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('region', { name: 'Inline comments' }).getByRole('button', { name: 'Edit comment 1' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit comment', exact: true });
  await page.setViewportSize({ width: 390, height: 700 });
  await expect(edit.getByRole('button', { name: 'Save', exact: true })).toBeInViewport();
  expect(await edit.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('inline-comment-390.png') });
  await edit.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Revise', exact: true }).click();
  const request = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/shared/revise'));
  await revise.getByRole('button', { name: 'Request revision', exact: true }).click();
  const input = (await request).postDataJSON();
  expect(input.stageId).toBe('requirements');
  expect(input.comment).toContain('Explain the validation boundary.');
  expect(input.comment).not.toContain('This is only for SPEC');
  await app.workspace.whenIdle();
});
test('workspace inline comments are included in repository implementation rework', async ({ page }) => {
  test.setTimeout(60000);
  // Management scenarios intentionally publish unreachable example URLs. Use an isolated center.
  const center = await seed('inline-center');
  await mkdir(join(center.source, 'team'), { recursive: true });
  await writeFile(join(center.source, 'team/coding-repositories.json'), JSON.stringify({ schemaVersion: 1, repositories: [{ name: 'coupon-api', url: git(backendPath, 'remote', 'get-url', 'origin') }, { name: 'storefront', url: git(frontendPath, 'remote', 'get-url', 'origin') }] }));
  git(center.source, 'add', 'team'); git(center.source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'Inline review presets'); git(center.source, 'push', center.remote, 'main');
  await app.workspace.addCenter({ name: 'Inline review center', url: center.remote, branch: 'main', rootDir: 'team', remoteId: 'inline-center' });
  const spec = await app.workspace.createSpec({ ticketId: 'INLINE-DEV', title: 'Repository review comments', remoteId: 'inline-center' });
  const shared = { specId: spec.specId, scope: 'shared' as const };
  const target = { specId: spec.specId, scope: 'dev' as const, repoId: backendId };
  async function runAndApprove(flowTarget: typeof shared | typeof target) {
    const view = await app.workspace.getFlow(flowTarget);
    await app.workspace.start(flowTarget, { stageId: view.currentStage.id, expectedRevision: view.currentStage.revision, expectedPhase: view.phase });
    await app.workspace.whenIdle();
    expect((await app.workspace.getFlow(flowTarget)).execution).toMatchObject({ status: 'waiting_review' });
    await app.workspace.approve(flowTarget, { stageId: view.currentStage.id, expectedRevision: view.currentStage.revision, expectedPhase: view.phase });
  }
  await runAndApprove(shared); await runAndApprove(shared);
  await app.workspace.setMapping(backendId, backendPath); await app.workspace.ensureDev(spec.specId, backendId);
  await runAndApprove(target); await runAndApprove(target);
  const view = await app.workspace.getFlow(target);
  await app.workspace.start(target, { stageId: 'develop', expectedRevision: view.currentStage.revision, expectedPhase: 'implementation' });
  await app.workspace.whenIdle();
  await page.goto(url + '/specs/' + spec.specId + '/dev/' + backendId);
  const summary = page.locator('.ws-report-content .ws-annotatable .md-body p').first();
  await expect(summary).toContainText('Implemented coupon validation');
  await selectForComment(summary);
  const editor = page.getByRole('dialog', { name: 'Add comment', exact: true });
  await editor.getByRole('textbox', { name: 'Comment', exact: true }).fill('Also preserve validation for expired coupons.');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  let release!: () => void;
  heldExecution = { specId: spec.specId, wait: new Promise<void>(resolve => { release = resolve; }) };
  try {
    await page.getByRole('button', { name: 'Revise', exact: true }).click();
    const dialog = page.locator('.ws-foot-revising');
    await expect(dialog).toContainText('Also preserve validation');
    const request = page.waitForRequest(r => r.method() === 'POST' && r.url().includes('/reports/') && r.url().endsWith('/review'));
    await dialog.getByRole('button', { name: 'Request revision', exact: true }).click();
    const input = (await request).postDataJSON();
    expect(input.verdict).toBe('needs_revision'); expect(input.expectedReviewId).toBeTruthy();
    expect(input.comment).toContain('Implemented coupon validation');
    expect(input.comment).toContain('Also preserve validation for expired coupons.');
    await expect.poll(() => heldExecution?.turn?.prompt ?? '').toContain('Also preserve validation for expired coupons.');
    await expect(page.getByRole('region', { name: 'Inline comments' })).toHaveCount(0);
  } finally { release(); heldExecution = undefined; await app.workspace.whenIdle(); }
});

test('E2E Test waits for Shared, uses one reviewable stage and preserves the old URL', async ({ page }, info) => {
  test.setTimeout(60000);
  const spec = await app.workspace.createSpec({ ticketId: 'E2E-UI', title: 'Coupon test design', workflowKind: 'documentation' });
  const count = turns.length;
  await page.goto(url + '/specs/' + spec.specId + '/test?stage=e2e_design');
  await expect(page).toHaveURL(url + '/specs/' + spec.specId + '/e2e?stage=e2e_design');
  await expect(page.getByRole('heading', { name: 'E2E Test', exact: true })).toBeVisible();
  await expect(page.getByText('Approve the Shared workflow before starting test design.')).toBeVisible();
  expect(turns).toHaveLength(count);
  const shared = { specId: spec.specId, scope: 'shared' as const };
  for (const stageId of ['spec', 'requirements'] as const) {
    await app.workspace.start(shared, { stageId, expectedRevision: 0 }); await app.workspace.whenIdle();
    await app.workspace.approve(shared, { stageId, expectedRevision: 0 });
  }
  await page.reload();
  const navigation = page.getByRole('navigation', { name: 'Workflow stages' });
  await expect(navigation.getByRole('button')).toHaveCount(1);
  await expect(navigation.getByRole('button', { name: 'Select test design', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Repository', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Map local directory', exact: true })).toHaveCount(0);
  const beforeStart = turns.length;
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeEnabled();
  expect(turns).toHaveLength(beforeStart + 1); expect(turns.at(-1)?.stage).toBe('e2e_design');
  await page.getByRole('button', { name: 'Revise', exact: true }).click();
  await page.getByPlaceholder('Overall revision comment (optional)…').fill('Cover invalid coupons');
  await page.getByRole('button', { name: 'Request revision', exact: true }).click();
  await expect.poll(async () => (await app.workspace.getFlow({ specId: spec.specId, scope: 'e2e' })).currentStage.revision).toBe(1);
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByText('E2E test design is approved.', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open Dev', exact: true })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('e2e-test-design-approved.png') });
  await page.getByRole('link', { name: 'View Spec', exact: true }).click();
  await expect(page).toHaveURL(url + '/specs/' + spec.specId);
});

test('prompt categories keep Shared untitled, DEV second and E2E Test last', async ({ page }, info) => {
  await page.goto(url + '/prompts');
  await expect(page.locator('.ws-prompt-toggle')).toHaveCount(9);
  const categories = page.locator('.ws-prompt-category');
  await expect(categories).toHaveCount(3);
  await expect(categories.nth(0).getByRole('heading')).toHaveCount(0);
  await expect(categories.nth(0).locator('.ws-prompt-stage')).toHaveText(['SPEC', 'REQUIREMENTS']);
  await expect(categories.nth(1).getByRole('heading', { name: 'DEV', exact: true })).toBeVisible();
  await expect(categories.nth(1).locator('.ws-prompt-stage')).toHaveText(['DESIGN', 'DEVELOP', 'TEST', 'BUILD', 'DEPLOY', 'OPS']);
  await expect(categories.nth(2).getByRole('heading', { name: 'E2E Test', exact: true })).toBeVisible();
  await expect(categories.nth(2).locator('.ws-prompt-stage')).toHaveText(['test design']);
  await expect(page.getByText('9 stage templates', { exact: false })).toBeVisible();
  await categories.nth(2).getByRole('button', { name: 'test design', exact: false }).click();
  await expect(page).toHaveURL(/stage=e2e_design/);
  await expect(page.getByRole('region', { name: 'test design prompt', exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('prompt-categories.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('prompt-categories-mobile.png') });
});


test('approval progress uses an informational bar with the archive hint above the stage card', async ({ page }, info) => {
  const metadata = await app.workspace.createSpec({ ticketId: 'APPROVAL-STYLE', title: 'Archive progress', autoRun: true }); await app.workspace.whenIdle();
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/workspace/specs/' + metadata.specId + '/shared/approve', async route => {
    await held; const response = await route.fetch(); await route.fulfill({ response });
  });
  try {
    await page.goto(url + '/specs/' + metadata.specId);
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    const bar = page.locator('.ws-approval-status');
    await expect(bar).toBeVisible(); await expect(bar).toHaveAttribute('role', 'status');
    await expect(bar).not.toHaveClass(/ws-error|ws-approval-status--failed/);
    await expect(bar.getByText('Approving…', { exact: true })).toBeVisible();
    await expect(bar).toContainText('translated for the archive');
    await expect(bar.getByRole('button', { name: 'Retry approval' })).toHaveCount(0);
    await expect(page.locator('.ws-foot')).not.toContainText('translated for the archive');
    const styles = await bar.evaluate(element => { const style = getComputedStyle(element); return { color: style.color, background: style.backgroundColor, borderRadius: style.borderRadius }; });
    expect(styles.color).toBe('rgb(36, 90, 145)'); expect(styles.background).toBe('rgb(240, 247, 255)'); expect(styles.borderRadius).toBe('12px');
    await page.screenshot({ path: info.outputPath('approving-status.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath('approving-status-mobile.png') });
    release();
    await expect(bar).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Select REQUIREMENTS', exact: true })).toHaveAttribute('aria-current', 'step');
  } finally { release(); }
});


test('Configured documentation references render below stage Markdown and follow review and revision flow', async ({ page }, info) => {
    const before = documentSearchQueries.length;
    const spec = await app.workspace.createSpec({ ticketId: 'DOCREF-1', title: 'Documentation workflow', workflowKind: 'standard', autoRun: true });
    await app.workspace.whenIdle();
    await page.goto(url + '/specs/' + spec.specId);
    const document = page.locator('.ws-document .md-body');
    await expect(document.getByRole('heading', { name: 'References', exact: true })).toHaveCount(1);
    await expect(document.getByRole('link', { name: 'Example API Guide', exact: true })).toHaveAttribute('href', 'https://docs.example.test/guides/api');
    await expect(document).not.toContainText('specflow:references');
    await document.getByRole('heading', { name: 'References', exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('documentation-reference-footer.png') });
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Select REQUIREMENTS', exact: true })).toHaveAttribute('aria-current', 'step');
    await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
    expect(documentSearchQueries.length).toBe(before + 1);
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(document.getByRole('link', { name: 'Example Lifecycle Guide', exact: true })).toBeVisible();
    await expect(document.getByRole('link', { name: 'Example API Guide', exact: true })).toBeVisible();
    const supplied = documentSearchQueries.length;
    expect(supplied).toBe(before + 2);
    await page.getByRole('button', { name: 'Revise', exact: true }).click();
    await page.getByPlaceholder('Overall revision comment (optional)…').fill('Clarify the import prerequisites');
    await page.getByRole('button', { name: 'Request revision', exact: true }).click();
    await expect.poll(async () => (await app.workspace.artifact({ specId: spec.specId, scope: 'shared' }, 'requirements')).revision).toBe(1);
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
    await expect(document.getByRole('heading', { name: 'References', exact: true })).toHaveCount(1);
    expect(documentSearchQueries.length).toBe(supplied);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await document.getByRole('heading', { name: 'References', exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('documentation-reference-footer-mobile.png') });
});
