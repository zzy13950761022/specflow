import { randomUUID } from 'node:crypto';
import { WorkspaceConfig } from './config.js';
import { WorkspaceStore } from './store.js';
import { readJson, writeJson } from './io.js';
import { runGit } from './git-command.js';
import { AgentSettingsStore } from '../automation/agent-settings.js';
import type { AgentLanguage } from '../core/agent-profile.js';
import type { ApprovalIntent, FlowTarget } from './models.js';
import { WorkspaceTranslator, translationHash, translationNeedsEnglish, collectTranslatable, TRANSLATION_VERSION, type TranslationKind, type TerminologyRepository } from './translation.js';

export interface ReadingTranslation { status: 'original' | 'translated' | 'failed'; language: AgentLanguage; error?: string }
interface TranslationCache<T> { sourceHash: string; contextHash: string; version: string; value: T; approvedOriginal?: boolean }
export class WorkspaceLanguageService {
  private pending = new Map<string, Promise<unknown>>();
  constructor(private config: WorkspaceConfig, private settings: AgentSettingsStore, private translator: WorkspaceTranslator) {}
  private async repositories(remoteId: string): Promise<TerminologyRepository[]> {
    const config = await this.config.read();
    const center = config.centers.find(c => c.remoteId === remoteId);
    const repositories = config.codingRepositories.filter(repo => remoteId === 'local' ? repo.sources.includes('local') : center?.codingRepoIds.includes(repo.repoId));
    return Promise.all(repositories.map(async repo => {
      const base: TerminologyRepository = { repoId: repo.repoId, name: repo.name, commit: repo.commit };
      try {
        const path = this.config.codingCheckout(repo.repoId);
        const commit = repo.commit ?? (await runGit(path, ['rev-parse', 'HEAD'])).trim();
        {
          const sections: string[] = [];
          for (const name of ['README.md', 'AGENTS.md']) {
            const content = await runGit(path, ['show', commit + ':' + name]).catch(() => '');
            sections.push(content.slice(0, 8000));
          }
          const paths = (await runGit(path, ['ls-tree', '-r', '--name-only', commit])).split('\n').filter(name => /\.(ts|tsx|java|cds|kt)$/.test(name) && !/(node_modules|dist|\.test\.|\.spec\.)/.test(name)).slice(0, 8);
          const names = new Set<string>();
          for (const name of paths) {
            const content = await runGit(path, ['show', commit + ':' + name]);
            for (const match of content.slice(0, 8000).matchAll(/\b(?:class|interface|enum|entity|type|function)\s+([A-Za-z][A-Za-z0-9_]*)/g)) names.add(match[1]);
          }
          const quote = String.fromCharCode(96);
          sections.push([...names].map(name => quote + name + quote).join(' '));
          return { ...base, path, commit, context: sections.filter(Boolean).join('\n\n') };
        }
      } catch { return base; } // A missing cache must not prevent reading an archived document.
    }));
  }
  async read<T>(store: WorkspaceStore, target: FlowTarget, remoteId: string, value: T, kind: TranslationKind, language: AgentLanguage): Promise<{ value: T; translation: ReadingTranslation }> {
    if (language === 'en' || !collectTranslatable(value, kind).length) return { value, translation: { status: 'original', language } };
    try {
      const repositories = await this.repositories(remoteId);
      const sourceHash = translationHash(value), contextHash = translationHash(repositories);
      const key = translationHash({ sourceHash, contextHash, kind, language, version: TRANSLATION_VERSION });
      const path = store.localPath(target, 'translations/zh-CN/' + key + '.json');
      const cached = await readJson<TranslationCache<T> | null>(path, null).catch(() => null);
      if (cached?.sourceHash === sourceHash && cached.contextHash === contextHash && cached.version === TRANSLATION_VERSION) return { value: cached.value, translation: { status: 'translated', language } };
      let work = this.pending.get(path);
      if (!work) {
        work = (async () => {
          const profile = await this.settings.resolve();
          const translated = await this.translator.translate({ value, kind, language, profile, repositories, runtime: store.localPath(target, 'agent-runtime/translations/' + randomUUID()) });
          const approved = await readJson<TranslationCache<T> | null>(path, null).catch(() => null);
          if (approved?.approvedOriginal && approved.sourceHash === sourceHash && approved.contextHash === contextHash && approved.version === TRANSLATION_VERSION) return approved.value;
          await writeJson(path, { sourceHash, contextHash, version: TRANSLATION_VERSION, value: translated });
          return translated;
        })();
        this.pending.set(path, work);
        void work.finally(() => { if (this.pending.get(path) === work) this.pending.delete(path); }).catch(() => {});
      }
      return { value: await work as T, translation: { status: 'translated', language } };
    } catch (error) { return { value, translation: { status: 'failed', language, error: (error as Error).message } }; }
  }
  async publication(store: WorkspaceStore, remoteId: string, intent: ApprovalIntent): Promise<Record<string, string | null>> {
    const files = structuredClone(intent.originalFiles ?? intent.files);
    const selected: Array<{ path: string; kind: TranslationKind; value: unknown }> = [];
    for (const [path, bytes] of Object.entries(files)) {
      if (bytes === null) continue;
      const prefix = store.flowRelativePath(intent.target) + '/';
      const name = path.slice(prefix.length);
      if (!path.startsWith(prefix)) continue; // Metadata and Git infrastructure are never translated.
      if (!/^(artifacts|reviews)\/.*\.md$/.test(name)) continue;
      const kind: TranslationKind = 'markdown';
      const text = Buffer.from(bytes, 'base64').toString('utf8');
      const value = kind === 'markdown' ? text : JSON.parse(text);
      if (translationNeedsEnglish(value, kind)) selected.push({ path, kind, value });
    }
    if (!selected.length) return files;
    const profile = intent.publicationProfile;
    if (!profile) throw new Error('Configure an Agent before translating this approval into English');
    const repositories = await this.repositories(remoteId);
    for (const file of selected) {
      const translated = await this.translator.translate({ value: file.value, kind: file.kind, language: 'en', profile, repositories, runtime: store.localPath(intent.target, 'agent-runtime/translations/' + randomUUID()) });
      files[file.path] = Buffer.from(file.kind === 'markdown' ? translated as string : JSON.stringify(translated, null, 2) + '\n').toString('base64');
    }
    return files;
  }
  async cacheApprovedMarkdown(store: WorkspaceStore, remoteId: string, intent: ApprovalIntent): Promise<void> {
    if (intent.status !== 'complete' || !intent.originalFiles) return;
    const repositories = await this.repositories(remoteId);
    const contextHash = translationHash(repositories);
    const prefix = store.flowRelativePath(intent.target) + '/';
    for (const [path, originalBytes] of Object.entries(intent.originalFiles)) {
      if (originalBytes === null || !path.startsWith(prefix) || !/^artifacts\/.*\.md$/.test(path.slice(prefix.length))) continue;
      const publishedBytes = intent.files[path];
      if (publishedBytes === null || publishedBytes === undefined) continue;
      const original = Buffer.from(originalBytes, 'base64').toString('utf8');
      if (!translationNeedsEnglish(original, 'markdown')) continue;
      const published = Buffer.from(publishedBytes, 'base64').toString('utf8');
      const sourceHash = translationHash(published);
      const key = translationHash({ sourceHash, contextHash, kind: 'markdown', language: 'zh-CN', version: TRANSLATION_VERSION });
      const cachePath = store.localPath(intent.target, 'translations/zh-CN/' + key + '.json');
      await writeJson(cachePath, { sourceHash, contextHash, version: TRANSLATION_VERSION, value: original, approvedOriginal: true } satisfies TranslationCache<string>);
    }
  }
}
