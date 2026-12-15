import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { StageIdSchema, WORKSPACE_STAGE_IDS, type StageId } from '../core/schemas.js';
import { BLUEPRINT_DEFAULTS } from '../prompts/template-defaults.js';
import { SpecCenterService } from './centers.js';
import { GitWorkspace } from './git.js';
import { commitWorkspaceTree } from './git-commit.js';
import { readJson, writeJson } from './io.js';
import { containedPath, safeId } from './paths.js';
import { SaveTemplateSchema, TemplateOperationSchema, TemplateRequestIdSchema, TemplateError, contentHash, templateDigest, templateSource, type TemplateOperation, type SaveTemplateInput, type TemplateView, type TemplateResult, type TemplatePublication, type TemplateSnapshot } from './template-schema.js';
export { TemplateError } from './template-schema.js';
interface Receipt { stageId: StageId; kind: 'save' | 'reset'; input: TemplateOperation | SaveTemplateInput; files: Record<string, string | null>; status: TemplatePublication['status']; baseCommit: string | null; commit?: string }
/** Publishes exactly the reviewed template and sidecar, independently of workflow gates. */
export class TemplateManagement {
  constructor(readonly centers: SpecCenterService) {}
  private directory(id: string) { return join(this.centers.config.home, 'workspace-settings', safeId(id), 'template-requests'); }
  private receiptPath(id: string, requestId: string) { return join(this.directory(id), TemplateRequestIdSchema.parse(requestId) + '.json'); }
  private parse<T>(schema: z.ZodType<T>, value: unknown): T { const result = schema.safeParse(value); if (!result.success) throw new TemplateError('Invalid template request: ' + result.error.issues.map(issue => issue.message).join('; '), 400); return result.data; }
  private async receipts(id: string) {
    const dir = this.directory(id), files = await readdir(dir).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error; });
    const receipts: Receipt[] = [];
    for (const file of files.filter(file => file.endsWith('.json'))) { const receipt = await readJson<Receipt | null>(join(dir, file), null); if (receipt) receipts.push(receipt); }
    return receipts;
  }
  private incomplete(receipt: Receipt) { return !['applied', 'conflict'].includes(receipt.status); }
  private publication(receipt: Receipt): TemplatePublication { return { status: receipt.status, commit: receipt.commit ?? null, requestId: receipt.input.requestId }; }
  private async context(id: string, stage: StageId) {
    const stageId = this.parse(StageIdSchema, stage);
    if (id !== 'local' && !(await this.centers.config.read()).centers.some(center => center.remoteId === id)) throw new TemplateError('Workspace not found', 404);
    const store = await this.centers.getStore(id), center = id === 'local' ? null : await this.centers.getCenter(id);
    const git = new GitWorkspace(store, { home: this.centers.config.home, ...(center ? { remote: 'origin', branch: center.branch } : {}) });
    if (id === 'local') await this.centers.config.locks.withLock('checkout', store.checkout, 'initialize-template-workspace', () => git.initializeLocal());
    const path = (store.rootDir === '.' ? '' : store.rootDir + '/') + 'prompt-templates/' + stageId + '.md', metaPath = path.slice(0, -3) + '.meta.json';
    await containedPath(store.checkout, path); await containedPath(store.checkout, metaPath);
    return { store, git, stageId, path, metaPath };
  }
  private async blobs(git: GitWorkspace, commit: string, path: string, metaPath: string) {
    const template = await git.blobs(commit, path), metadata = await git.blobs(commit, metaPath);
    return { template: template[path] ?? null, metadata: metadata[metaPath] ?? null };
  }
  private async view(id: string, ctx: Awaited<ReturnType<TemplateManagement['context']>>): Promise<TemplateView> {
    const { git, stageId, path, metaPath } = ctx;
    const pending = (await this.receipts(id)).find(receipt => receipt.stageId === stageId && this.incomplete(receipt));
    let commit = await git.head();
    // Integration may advance HEAD before sync or receipt completion fails. Keep
    // the last applied Git snapshot effective until the immutable request is recovered.
    if (pending && await this.ancestor(git, pending.commit, commit)) commit = pending.baseCommit ?? '';
    const expectedBlobs = await this.blobs(git, commit, path, metaPath);
    const content = expectedBlobs.template ? await git.git(['cat-file', 'blob', expectedBlobs.template]) : BLUEPRINT_DEFAULTS[stageId];
    const metadata = expectedBlobs.metadata ? z.record(z.unknown()).parse(JSON.parse(await git.git(['cat-file', 'blob', expectedBlobs.metadata]))) : null;
    const source = expectedBlobs.template ? templateSource(content, metadata) : 'blueprint-default', digest = templateDigest(content, source);
    return { remoteId: id, stageId, content, metadata, source, path, commit: commit || null, digest, templateDigest: digest, expectedBlobs, ...(pending ? { pendingRequestId: pending.input.requestId, publication: this.publication(pending) } : {}) };
  }
  async snapshotUnlocked(id: string, stage: StageId) {
    const ctx = await this.context(id, stage);
    return this.centers.config.locks.withLock('checkout', ctx.store.checkout, 'template-snapshot', () => this.view(id, ctx));
  }
  async pin(id: string, stage: StageId): Promise<TemplateSnapshot> { const view = await this.snapshotUnlocked(id, stage); return { remoteId: id, stageId: view.stageId, content: view.content, source: view.source, commit: view.commit, digest: view.digest }; }
  async snapshot(id: string, stage: StageId) { return this.centers.config.locks.withLifecycle('template-snapshot', () => this.snapshotUnlocked(id, stage)); }
  async list(id: string) { return this.centers.config.locks.withLifecycle('template-list', async () => { const views: TemplateView[] = []; for (const stage of WORKSPACE_STAGE_IDS) views.push(await this.snapshotUnlocked(id, stage)); return views; }); }
  async save(id: string, stage: StageId, input: SaveTemplateInput) { return this.operation(id, stage, 'save', this.parse(SaveTemplateSchema, input)); }
  async reset(id: string, stage: StageId, input: TemplateOperation) { return this.operation(id, stage, 'reset', this.parse(TemplateOperationSchema, input)); }
  async retry(id: string, stage: StageId, requestId: string) {
    this.parse(TemplateRequestIdSchema, requestId);
    return this.centers.config.locks.withLifecycle('retry-template', async () => {
      await this.context(id, stage); const receipt = await readJson<Receipt | null>(this.receiptPath(id, requestId), null);
      if (!receipt || receipt.stageId !== stage) throw new TemplateError('Template request not found', 404);
      return this.publishUnlocked(id, stage, receipt.kind, receipt.input);
    });
  }
  private async operation(id: string, stage: StageId, kind: Receipt['kind'], input: Receipt['input']) { return this.centers.config.locks.withLifecycle('publish-template', () => this.publishUnlocked(id, stage, kind, input)); }
  private async clean(ctx: Awaited<ReturnType<TemplateManagement['context']>>, view: TemplateView) {
    // Blob hashes alone miss staged executable-bit changes. Inspect Git's
    // complete target status before freezing a request, including file modes.
    const status = await ctx.git.git(['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all', '--', ctx.path, ctx.metaPath]);
    if (status.trim()) throw new TemplateError('Template has local changes; resolve or commit them before publication', 409);
    for (const [path, blob] of [[ctx.path, view.expectedBlobs.template], [ctx.metaPath, view.expectedBlobs.metadata]] as const) {
      let content: Buffer | null = null; try { content = await readFile(await containedPath(ctx.store.checkout, path)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const worktree = content === null ? null : (await ctx.git.git(['hash-object', '--stdin'], { input: content })).trim();
      const indexed = (await ctx.git.git(['ls-files', '--stage', '-z', '--', path])).split('\u0000').filter(Boolean);
      const index = indexed[0]?.split(' ')[1] ?? null;
      if (worktree !== blob || index !== blob || indexed.some(entry => entry.split(' ')[2]?.split('\t')[0] !== '0')) throw new TemplateError('Template has local changes; resolve or commit them before publication', 409);
    }
  }
  private async preserveModes(ctx: Awaited<ReturnType<TemplateManagement['context']>>, receipt: Receipt) {
    // Integration preserves later content edits by hash, but cannot preserve
    // changed executable/symlink modes. Leave the frozen request retryable.
    for (const cached of [false, true]) {
      const changes = await ctx.git.git(['--no-optional-locks', 'diff', '--raw', ...(cached ? ['--cached'] : []), '--', ctx.path, ctx.metaPath]);
      for (const change of changes.split('\n').filter(Boolean)) {
        const [before, after] = change.split(' ');
        const beforeMode = before.slice(1);
        const changedMode = beforeMode !== after && beforeMode !== '000000' && after !== '000000';
        const incompatibleAddition = beforeMode === '000000' && after !== '000000' && after !== '100644';
        if (changedMode || incompatibleAddition) {
          throw new TemplateError('Template file mode changed locally; restore or commit the mode change before retrying publication', 503, receipt.input.requestId, this.publication(receipt));
        }
      }
    }
  }
  private async createCommit(ctx: Awaited<ReturnType<TemplateManagement['context']>>, receipt: Receipt, parent: string) {
    const temporary = await mkdtemp(join(tmpdir(), 'specflow-template-'));
    try {
      const env = { GIT_INDEX_FILE: join(temporary, 'index') };
      await ctx.git.git(parent ? ['read-tree', parent] : ['read-tree', '--empty'], { env });
      for (const [path, content] of Object.entries(receipt.files)) {
        if (content === null) await ctx.git.git(['update-index', '--force-remove', '--', path], { env });
        else { const blob = (await ctx.git.git(['hash-object', '-w', '--stdin'], { input: content })).trim(); await ctx.git.git(['update-index', '--add', '--cacheinfo', '100644', blob, path], { env }); }
      }
      const tree = (await ctx.git.git(['write-tree'], { env })).trim();
      return commitWorkspaceTree(ctx.store.checkout, tree, parent, 'Update ' + receipt.stageId + ' prompt template\n\nSpecflow-Template-Request: ' + receipt.input.requestId);
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }
  private async ancestor(git: GitWorkspace, commit: string | undefined, head: string) { if (!commit || !head) return false; try { await git.git(['merge-base', '--is-ancestor', commit, head]); return true; } catch { return false; } }
  private async publishUnlocked(id: string, stage: StageId, kind: Receipt['kind'], input: Receipt['input']): Promise<TemplateResult> {
    const ctx = await this.context(id, stage), receiptPath = this.receiptPath(id, input.requestId);
    let receipt = await readJson<Receipt | null>(receiptPath, null);
    if (receipt && (receipt.stageId !== stage || receipt.kind !== kind || JSON.stringify(receipt.input) !== JSON.stringify(input))) throw new TemplateError('Template request payload changed; retry the original request', 409);
    if (receipt?.status === 'conflict') throw new TemplateError('Template changed; refresh and submit a newly reviewed request', 409, input.requestId, this.publication(receipt));
    try {
      await this.centers.config.locks.withLock('checkout', ctx.store.checkout, 'publish-template', async () => {
        if (receipt?.status === 'applied') return;
        const pending = (await this.receipts(id)).find(other => this.incomplete(other) && other.input.requestId !== input.requestId);
        if (pending) throw new TemplateError('Retry the pending template publication first', 409, pending.input.requestId, this.publication(pending));
        if (!receipt) {
          const view = await this.view(id, ctx); await this.clean(ctx, view);
          if (JSON.stringify(view.expectedBlobs) !== JSON.stringify(input.expectedBlobs) || view.templateDigest !== input.templateDigest) throw new TemplateError('Template changed; refresh before publishing', 409);
          const content = kind === 'save' ? (input as SaveTemplateInput).content : null;
          const metadata = content === null ? null : JSON.stringify({ ...view.metadata, curated: true, status: 'curated', curatedHash: contentHash(content) }, null, 2) + '\n';
          receipt = { stageId: stage, kind, input, files: { [ctx.path]: content, [ctx.metaPath]: metadata }, baseCommit: view.commit, status: 'prepared' };
          await writeJson(receiptPath, receipt);
        }
        const frozen = receipt;
        await this.preserveModes(ctx, frozen);
        let head = await ctx.git.fetch();
        let published = await this.ancestor(ctx.git, frozen.commit, head);
        const assertUnchanged = async () => {
          const actual = await this.blobs(ctx.git, head, ctx.path, ctx.metaPath);
          if (JSON.stringify(actual) !== JSON.stringify(input.expectedBlobs)) { frozen.status = 'conflict'; await writeJson(receiptPath, frozen); throw new TemplateError('Template changed remotely; refresh and submit a newly reviewed request', 409, input.requestId, this.publication(frozen)); }
          if (actual.template === null && templateDigest(BLUEPRINT_DEFAULTS[stage], 'blueprint-default') !== input.templateDigest) { frozen.status = 'conflict'; await writeJson(receiptPath, frozen); throw new TemplateError('Blueprint default changed; review the new template', 409, input.requestId, this.publication(frozen)); }
        };
        if (!published) {
          await assertUnchanged();
          if (!frozen.commit) await this.clean(ctx, await this.view(id, ctx));
          for (let attempt = 0; attempt < 2; attempt++) {
            frozen.commit = await this.createCommit(ctx, frozen, head); frozen.status = 'committed'; await writeJson(receiptPath, frozen);
            if (!ctx.git.remote) break;
            try { await ctx.git.git(['push', ctx.git.remote, frozen.commit + ':refs/heads/' + ctx.git.branch]); published = true; break; }
            catch (error) {
              const previousHead = head; head = await ctx.git.fetch();
              if (await this.ancestor(ctx.git, frozen.commit, head)) { published = true; break; }
              await assertUnchanged();
              if (attempt || head === previousHead) throw error;
            }
          }
        }
        if (ctx.git.remote) { frozen.status = 'published'; await writeJson(receiptPath, frozen); }
        else {
          await this.preserveModes(ctx, frozen);
          await ctx.git.integrate(published ? head : frozen.commit!, (await ctx.store.listFlows()).map(target => ctx.store.flowRelativePath(target)));
        }
      });
      const frozen = receipt!;
      if (frozen.status !== 'applied') {
        if (ctx.git.remote) {
          await this.centers.config.locks.withLock('checkout', ctx.store.checkout, 'template-mode-check', () => this.preserveModes(ctx, frozen));
          const result = await this.centers.syncUnlocked(id, { syncCodingRepositories: false }); if (result.status === 'failed') throw new Error(result.error ?? 'Workspace sync failed');
        }
        frozen.status = 'applied'; await writeJson(receiptPath, frozen);
      }
      const template = await this.snapshotUnlocked(id, stage), publication = this.publication(frozen);
      return { template: { ...template, publication }, requestId: input.requestId, publication };
    } catch (error) {
      if (error instanceof TemplateError) throw error;
      throw new TemplateError((error as Error).message, 503, input.requestId, receipt ? this.publication(receipt) : undefined);
    }
  }
}
