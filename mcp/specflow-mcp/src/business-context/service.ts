import { createHash } from 'node:crypto';
import { relative } from 'node:path';
import { policy, type StagePolicy } from './policy.js';
import { HashSchema, ReferenceSnapshotSchema, type DynamicDocumentSelection, type DynamicExcerpt,
  type DynamicFragmentSelection, type DynamicReferenceEntry, type ReferenceSnapshot } from './schemas.js';
import { BusinessContextSelector, type SelectorInput } from './selector.js';
import { extractDynamicFragments, indexDynamicFragments } from './fragments.js';
import { parseReferences, type SnapshotRecord } from './references.js';
import { DocumentsMcpClient } from './documents-mcp-client.js';
import { sanitizeSearchConcepts } from './search-concepts.js';
import { prioritizeCatalog } from './catalog-relevance.js';
import { loadDocumentationProvider, type DocumentationProviderConfig, type FetchedDocument } from './source.js';
import { snapshotExcerpts, snapshotReferences } from './snapshot-material.js';
import { readJson, writeJson } from '../workspace/io.js';
import { containedPath, safeId } from '../workspace/paths.js';
import type { WorkspaceStore } from '../workspace/store.js';
import type { FlowTarget } from '../workspace/models.js';
import type { RunAuthority } from '../workspace/application.js';
import type { StageId } from '../core/schemas.js';

export interface PinnedBusinessContext { source: DocumentationProviderConfig | null; policy: StagePolicy }
export interface SourceArtifact { store: WorkspaceStore; target: FlowTarget; stageId: StageId; revision: number; content: string }
export interface BusinessContextReuse {
  stageId: StageId; revision: number; phase: RunAuthority['phase']; snapshotHash: string | null; sourceRevision: number; sourcePhase: RunAuthority['phase'];
  reviewedReferences: Array<{ snapshotHash: string | null; sourceIds: string[] }>;
}
interface Preparation { store: WorkspaceStore; target: FlowTarget; authority: RunAuthority; pinned: PinnedBusinessContext; parents: SourceArtifact[]; baseline?: SourceArtifact; signal: AbortSignal; selector?: SelectorInput; reuse?: BusinessContextReuse }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hashSnapshot = (snapshot: ReferenceSnapshot) => digest(ReferenceSnapshotSchema.parse(snapshot));
const sameTarget = (a: FlowTarget, b: FlowTarget) => a.specId === b.specId && a.scope === b.scope && (a.scope !== 'dev' || b.scope === 'dev' && a.repoId === b.repoId);
const sameAuthority = (a: RunAuthority, b: RunAuthority) => a.runId === b.runId && a.stageId === b.stageId && a.revision === b.revision && a.phase === b.phase;
const sourceIds = (snapshot: ReferenceSnapshot) => snapshotReferences(snapshot).map(reference => reference.source.sourceId).sort();
const sameIds = (left: string[], right: string[]) => [...left].sort().join() === [...right].sort().join();
async function path(store: WorkspaceStore, target: FlowTarget, name: string) {
  return containedPath(store.checkout, relative(store.checkout, store.localPath(target, 'business-context/' + name)));
}
function inheritedSnapshot(record: SnapshotRecord, target: FlowTarget, authority: RunAuthority, inheritance: ReferenceSnapshot['inheritance']): SnapshotRecord {
  const snapshot = ReferenceSnapshotSchema.parse({
    ...record.snapshot, target, authority, inputMode: record.snapshot.references.length ? 'inherit' : 'none', inheritance,
    references: record.snapshot.references.map(reference => ({ ...reference, mode: 'inherited' })),
    parentSnapshotHashes: [record.hash],
  });
  return { snapshot, hash: hashSnapshot(snapshot) };
}

/** Run preparation returns data; the application commits it under its authority lock. */
export class BusinessContextService {
  constructor(private client: Pick<DocumentsMcpClient, 'createRun'> = new DocumentsMcpClient(),
    private selector = new BusinessContextSelector()) {}

  async pin(stageId: StageId): Promise<PinnedBusinessContext> {
    return { source: loadDocumentationProvider(), policy: policy(stageId) };
  }

  async read(store: WorkspaceStore, target: FlowTarget, hash: string, authority?: RunAuthority): Promise<SnapshotRecord | null> {
    HashSchema.parse(hash);
    const raw = await readJson<unknown>(await path(store, target, 'snapshots/' + hash + '.json'), null);
    if (raw === null) return null;
    const snapshot = ReferenceSnapshotSchema.parse(raw);
    if (hashSnapshot(snapshot) !== hash || !sameTarget(snapshot.target, target) || authority && !sameAuthority(snapshot.authority, authority)) {
      throw new Error('Business reference snapshot identity/hash mismatch');
    }
    return { hash, snapshot };
  }

  async save(store: WorkspaceStore, target: FlowTarget, record: SnapshotRecord): Promise<void> {
    if (hashSnapshot(record.snapshot) !== record.hash || !sameTarget(record.snapshot.target, target)) {
      throw new Error('Business reference snapshot identity/hash mismatch');
    }
    const existing = await this.read(store, target, record.hash);
    if (!existing) await writeJson(await path(store, target, 'snapshots/' + record.hash + '.json'), record.snapshot);
    await writeJson(await path(store, target, 'runs/' + safeId(record.snapshot.authority.runId) + '.json'), {
      authority: record.snapshot.authority, snapshotHash: record.hash,
    });
  }

  async prepare(input: Preparation): Promise<SnapshotRecord | null> {
    input.signal.throwIfAborted();
    if (input.reuse) return this.reuse(input);

    const inheritedReferences = new Map<string, DynamicReferenceEntry>();
    const inheritedExcerpts: DynamicExcerpt[] = [];
    const parentHashes: string[] = [];
    let baselineRecord: SnapshotRecord | undefined;
    let inheritance: ReferenceSnapshot['inheritance'] = 'none';
    for (const source of input.baseline ? [input.baseline] : input.parents) {
      const parsed = parseReferences(source.content);
      if (!parsed.hash) continue;
      const record = await this.read(source.store, source.target, parsed.hash);
      if (record) {
        if (record.snapshot.authority.stageId !== source.stageId || record.snapshot.authority.revision !== source.revision ||
            !sameIds(sourceIds(record.snapshot), parsed.links.map(link => link.source.sourceId))) {
          throw new Error('Approved reference snapshot identity mismatch');
        }
        parentHashes.push(record.hash);
        inheritedExcerpts.push(...snapshotExcerpts(record.snapshot));
        for (const reference of snapshotReferences(record.snapshot)) {
          inheritedReferences.set(reference.source.sourceId, { ...reference, mode: 'inherited' });
        }
        if (input.baseline) baselineRecord = record;
        if (inheritance !== 'approved-prose') inheritance = 'local-snapshot';
      } else {
        if (input.baseline) throw new Error('Previous draft reference snapshot unavailable');
        inheritance = 'approved-prose';
        for (const link of parsed.links) inheritedReferences.set(link.source.sourceId, {
          source: link.source, originStageId: source.stageId, mode: 'inherited',
        });
      }
    }
    if (input.baseline && baselineRecord) {
      input.signal.throwIfAborted();
      return inheritedSnapshot(baselineRecord, input.target, input.authority, inheritance);
    }

    const context = input.selector;
    if (!context || context.stageId !== input.authority.stageId || context.phase !== input.authority.phase) {
      throw new Error('Pinned business context selector input required');
    }
    if (!input.pinned.policy.inherit) {
      inheritedReferences.clear();
      inheritedExcerpts.length = 0;
      inheritance = 'none';
    }

    let sessionId: string | undefined;
    let concepts: Array<{ text: string; reason: string }> = [];
    let catalog: Awaited<ReturnType<ReturnType<DocumentsMcpClient['createRun']>['search']>> = [];
    let documents: DynamicDocumentSelection = { documents: [], noMaterialReason: null };
    let fetched: FetchedDocument[] = [];
    let discoveryReason: string | null = null;
    let fragmentSelection: DynamicFragmentSelection = { fragments: [], links: [], noMaterialReason: 'No business material was selected' };
    let fragmentSelectionRan = false;

    if (input.pinned.policy.discover && !input.pinned.source) {
      discoveryReason = 'No documentation source is configured; no external search was performed.';
    }
    if (input.pinned.policy.discover && input.pinned.source) {
      const first = await this.selector.selectConcepts(context);
      input.signal.throwIfAborted();
      sessionId = first.sessionId;
      concepts = sanitizeSearchConcepts(first.selection.concepts, context.sensitiveLiterals);
      discoveryReason = first.selection.noMaterialReason;
      if (concepts.length) {
        const run = this.client.createRun(input.signal);
        catalog = prioritizeCatalog(await run.search(concepts.map(item => item.text)), concepts.map(item => item.text));
        input.signal.throwIfAborted();
        if (!catalog.length) discoveryReason = 'No configured documents matched the selected concepts.';
        if (catalog.length) {
          const selected = await this.selector.selectDynamicDocuments(context, catalog, sessionId);
          input.signal.throwIfAborted();
          sessionId = selected.sessionId;
          documents = selected.selection;
          const entriesById = new Map(catalog.map(entry => [entry.source.documentId, entry]));
          if (documents.documents.some(item => !entriesById.has(item.documentId))) throw new Error('Document selection exceeds configured catalog.');
          const entries = documents.documents.map(item => entriesById.get(item.documentId)!);
          if (entries.length) {
            fetched = await run.fetch(entries);
            input.signal.throwIfAborted();
            if (fetched.length !== entries.length || fetched.some((item, index) =>
              item.source.documentId !== entries[index].source.documentId || item.source.sourceId !== entries[index].source.sourceId ||
              item.contentLength !== item.markdown.length || item.contentHash !== createHash('sha256').update(item.markdown).digest('hex'))) {
              throw new Error('Document source verification failed after retrieval.');
            }
          } else discoveryReason = documents.noMaterialReason;
        }
      }
    }

    const candidates = [...new Map([...inheritedExcerpts, ...fetched].map(item => [JSON.stringify([
      item.source.sourceId, item.contentHash, item.markdown,
    ]), item])).values()];
    const references = new Map<string, DynamicReferenceEntry>(inheritedReferences);
    for (const document of fetched) references.set(document.source.sourceId, {
      source: document.source, originStageId: input.authority.stageId, mode: 'supplemented',
    });

    let excerpts: DynamicExcerpt[] = [];
    if (candidates.length || references.size) {
      const index = input.pinned.policy.includeExcerpts ? indexDynamicFragments(candidates) : [];
      const local = new Set(candidates.map(candidate => candidate.source.sourceId));
      const links = [...references.values()].filter(reference =>
        !input.pinned.policy.includeExcerpts || !local.has(reference.source.sourceId));
      const selected = await this.selector.selectDynamicFragments(context, index, links, sessionId);
      input.signal.throwIfAborted();
      fragmentSelectionRan = true;
      sessionId = selected.sessionId;
      fragmentSelection = selected.selection;
      const indexed = new Set(index.flatMap(item => item.fragments.map(fragment =>
        item.source.source.sourceId + ':' + fragment.fragmentId)));
      if (fragmentSelection.fragments.some(item => !indexed.has(item.sourceId + ':' + item.fragmentId))) {
        throw new Error('Fragment selection exceeds dynamic fragment index');
      }
      const linkIds = new Set(links.map(link => link.source.sourceId));
      if (fragmentSelection.links.some(item => !linkIds.has(item.sourceId))) {
        throw new Error('Link selection exceeds approved dynamic references');
      }
      excerpts = input.pinned.policy.includeExcerpts ? extractDynamicFragments(index, fragmentSelection.fragments) : [];
      const keep = new Set([...excerpts.map(item => item.source.sourceId), ...fragmentSelection.links.map(item => item.sourceId)]);
      for (const sourceId of references.keys()) if (!keep.has(sourceId)) references.delete(sourceId);
    }
    input.signal.throwIfAborted();

    const finalReferences = [...references.values()];
    const noMaterialReason = finalReferences.length ? null :
      fragmentSelectionRan ? fragmentSelection.noMaterialReason : documents.noMaterialReason ?? discoveryReason ?? 'No business material was selected';
    const profileIdentity = { id: context.profile.id, agent: context.profile.agent,
      model: context.profile.model, provider: context.profile.provider };
    const snapshot = ReferenceSnapshotSchema.parse({
      schemaVersion: 3, policyVersion: 'generic-documents-v1', target: input.target, authority: input.authority,
      inputMode: finalReferences.some(reference => reference.mode === 'supplemented') ? 'supplement' : finalReferences.length ? 'inherit' : 'none',
      inheritance, references: finalReferences, excerpts, parentSnapshotHashes: [...new Set(parentHashes)],
      selection: {
        methodVersion: 'agent-mcp-search-v1', agentProfileId: context.profile.id, profileDigest: digest(profileIdentity),
        preparedRunId: input.authority.runId,
        inputDigest: digest({ target: input.target, stageId: context.stageId, phase: context.phase, brief: context.brief,
          approvedContext: context.approvedContext, template: context.template, parents: [...new Set(parentHashes)] }),
        concepts, search: { provider: input.pinned.source?.serverName ?? 'none', searchTool: input.pinned.source?.searchTool ?? '',
          readTool: input.pinned.source?.readTool ?? '', allowedOrigins: input.pinned.source?.allowedOrigins ?? [], k: 10 },
        catalog, documents: documents.documents, fetched: fetched.map(({ markdown: _markdown, ...record }) => record),
        fragments: fragmentSelection.fragments, links: fragmentSelection.links, noMaterialReason,
      },
    });
    return { snapshot, hash: hashSnapshot(snapshot) };
  }

  private async reuse(input: Preparation): Promise<SnapshotRecord | null> {
    const reuse = input.reuse!;
    if (reuse.stageId !== input.authority.stageId || reuse.revision !== input.authority.revision || reuse.phase !== input.authority.phase) {
      throw new Error('Business context reuse stage/version mismatch');
    }
    if (!reuse.reviewedReferences.length || reuse.reviewedReferences[0].snapshotHash !== reuse.snapshotHash) {
      throw new Error('Reviewed business reference identity mismatch');
    }
    let record: SnapshotRecord | null = null;
    for (const reviewed of reuse.reviewedReferences) {
      if (reviewed.snapshotHash === null) {
        if (reviewed.sourceIds.length) throw new Error('Reviewed business reference identity mismatch');
        continue;
      }
      const source = await this.read(input.store, input.target, reviewed.snapshotHash);
      if (!source || source.snapshot.authority.stageId !== reuse.stageId || source.snapshot.authority.revision !== reuse.sourceRevision ||
          source.snapshot.authority.phase !== reuse.sourcePhase || !sameIds(sourceIds(source.snapshot), reviewed.sourceIds)) {
        throw new Error('Reviewed business reference snapshot identity mismatch');
      }
      if (reviewed.snapshotHash === reuse.snapshotHash) record = source;
    }
    if (reuse.snapshotHash === null) return null;
    if (!record) throw new Error('Previous business context snapshot unavailable');
    input.signal.throwIfAborted();
    return inheritedSnapshot(record, input.target, input.authority, 'local-snapshot');
  }
}
