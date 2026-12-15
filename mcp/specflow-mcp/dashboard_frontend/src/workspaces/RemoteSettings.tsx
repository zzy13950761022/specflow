import { useEffect, useState } from 'react';
import { Dialog } from '../components/Dialog';
import { workspaceApi as service } from '../workspace-api';
import { PresetRepoDialog, type WorkspaceDestination } from './PresetRepoDialog';
import { RepositoryCard } from './RepositoryCard';
import type { RemovePresetRepo } from '../../../src/workspace/preset-schema';

type Centers = Awaited<ReturnType<typeof service.centers>>;
type Repository = Centers[number]['codingRepositories'][number];
type Row = WorkspaceDestination & { url: string; showSpecs: boolean; codingRepositories: Repository[]; syncStatus?: Centers[number]['syncStatus']; pendingRemoval?: RemovePresetRepo | null };

export function RemoteSettings({ centers, refresh, onClose, onRemoved }: { centers: Centers; refresh(): Promise<void>; onClose(): void; onRemoved(id: string): void }) {
  const [retainedCaches, setRetainedCaches] = useState<string[]>([]);
  const [adding, setAdding] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [form, setForm] = useState({ name: '', url: '', branch: 'specflow', rootDir: '/specflow' });
  const [managing, setManaging] = useState<Row | null>(null), [removing, setRemoving] = useState<Row | null>(null);
  const [removingRepository, setRemovingRepository] = useState<{ workspace: Row; repository: Repository; input: RemovePresetRepo } | null>(null);
  const [localRepos, setLocalRepos] = useState<Row['codingRepositories']>([]), [version, setVersion] = useState(0);
  const [localPendingRemoval, setLocalPendingRemoval] = useState<RemovePresetRepo | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    Promise.all([service.repositories(controller.signal), service.repositoryPresets('local', controller.signal)]).then(([value, snapshot]) => { if (!controller.signal.aborted) { setLocalRepos(value.filter(repo => repo.sources.includes('local') || repo.repoId === snapshot.pendingRemoval?.repoId)); setLocalPendingRemoval(snapshot.pendingRemoval ?? null); } }).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [version, centers]);
  const rows: Row[] = [{ remoteId: 'local', name: 'local', url: '', branch: 'main', rootDir: '.', showSpecs: true, codingRepositories: localRepos, pendingRemoval: localPendingRemoval }, ...centers];
  async function run(action: () => Promise<void>) {
    setBusy(true); setError('');
    try { await action(); await refresh(); } catch (e) { setError((e as Error).message); await refresh(); } finally { setBusy(false); }
  }
  async function prepareRemoval(workspace: Row, repository: Repository) {
    await run(async () => {
      const snapshot = await service.repositoryPresets(workspace.remoteId);
      if (snapshot.pending || snapshot.pendingRemoval && snapshot.pendingRemoval.repoId !== repository.repoId) throw new Error('Finish the pending configuration request before removing this repository.');
      setRemovingRepository({ workspace, repository, input: snapshot.pendingRemoval ?? { repoId: repository.repoId, expectedBlob: snapshot.expectedBlob, requestId: crypto.randomUUID() } });
    });
  }
  async function resolvePendingRemoval(workspace: Row) {
    await run(async () => {
      if (!workspace.pendingRemoval) return;
      try { await service.removeRepositoryPreset(workspace.remoteId, workspace.pendingRemoval); }
      catch (error) {
        // A healthy repository cancels an unpublished frozen removal. A
        // published removal is reconciled using that same reviewed request.
        if ((await service.repositoryPresets(workspace.remoteId)).pendingRemoval) throw error;
      }
      setVersion(v => v + 1);
    });
  }
  return <>
    <Dialog title="Remote settings" className="ws-workspace-dialog ws-remote-dialog" onClose={onClose} busy={busy || !!managing || !!removing || !!removingRepository}>
      <div className="dialog-body ws-form">
        <p className="ws-intro">Manage workspaces and their preset business repos. Enable a workspace to show its specs on the board; local specs are always included.</p>
        <div className="ws-section-heading"><h3>Workspace</h3><button className="ws-primary" disabled={busy} onClick={() => setAdding(!adding)}>＋ Add workspace</button></div>
        {adding && <form className="ws-workspace-card" onSubmit={e => { e.preventDefault(); void run(async () => { await service.addCenter(form); setAdding(false); setForm({ name: '', url: '', branch: 'specflow', rootDir: '/specflow' }); }); }}>
          <fieldset disabled={busy}><div className="ws-field-row">{(['name', 'url', 'branch', 'rootDir'] as const).map(key => <label className="ws-field" key={key}>{({ name: 'Name', url: 'GitHub URL', branch: 'Branch', rootDir: 'Root directory' })[key]}<input required aria-label={key === 'rootDir' ? 'rootDir' : undefined} value={form[key]} onChange={e => setForm({ ...form, [key]: e.target.value })}/></label>)}</div>
            <p className="ws-muted">Root directory is relative to the repository. Use / for the repository root. Adding saves and syncs immediately.</p>
            <div className="ws-actions"><button type="button" onClick={() => setAdding(false)}>Cancel</button><button type="submit" className="ws-primary">Add</button></div>
          </fieldset>
        </form>}
        {rows.map(row => <section className="ws-workspace-card" key={row.remoteId} aria-label={row.name}>
          <div className="ws-workspace-top"><span className="ws-document-icon" aria-hidden="true">▤</span><div className="ws-workspace-meta"><h4>{row.name}</h4><p className="ws-mono">{row.url || 'Local specifications'}</p>
            <div className="ws-workspace-tags"><span className="ws-badge">{row.branch}</span><span>Root: {row.rootDir === '.' ? '/' : row.rootDir}</span>{row.syncStatus && <span>{row.syncStatus.status}</span>}{row.syncStatus?.commit && <span title={row.syncStatus.commit}>{row.syncStatus.commit.slice(0, 8)}</span>}</div>
          </div><div className="ws-workspace-actions">{row.remoteId !== 'local' && <>
            <button disabled={busy} onClick={() => void run(async () => { const result = await service.sync(row.remoteId); if (result.status === 'failed') throw new Error(result.error); })}>Sync</button>
          </>}<label className="ws-toggle-label"><span className="ws-toggle"><input type="checkbox" role="switch" aria-label={'Show ' + row.name + ' in list'} checked={row.showSpecs} disabled={busy || row.remoteId === 'local'} onChange={e => { const checked = e.target.checked; void run(async () => { await service.visibility(row.remoteId, checked); }); }}/><span/></span>Show specs</label></div></div>
          {row.syncStatus?.error && <p role="alert" className="ws-error">{row.syncStatus.error}</p>}
          <details className="ws-repo-presets" open><summary><span className="ws-repo-presets-title">Preset business repos <span className="ws-badge">{row.codingRepositories.length}</span></span><button type="button" disabled={busy} onClick={e => { e.preventDefault(); setError(''); setManaging(row); }}>＋ Add repo</button></summary>
            <div className="ws-repo-grid">{row.codingRepositories.map(repo => <RepositoryCard key={repo.repoId} repository={repo} busy={busy} onRetry={() => void run(async () => { await service.retryRepositoryInitialization(row.remoteId, repo.repoId); setVersion(v => v + 1); })} onRemove={() => void prepareRemoval(row, repo)} />)}{!row.codingRepositories.length && <div className="ws-empty-preset"><p className="ws-muted">No business repositories in this workspace preset.</p></div>}</div>
          </details>
          {row.pendingRemoval && row.codingRepositories.some(repo => repo.repoId === row.pendingRemoval?.repoId && repo.syncStatus !== 'failed') && <div className="ws-notice"><p>A previous repository removal needs to be resolved.</p><button disabled={busy} onClick={() => void resolvePendingRemoval(row)}>Resolve pending removal</button></div>}
          {row.remoteId !== 'local' && <div className="ws-repo-tools"><button className="ws-danger" disabled={busy} onClick={() => { setError(''); setRemoving(row); }}>Remove workspace</button></div>}
        </section>)}
        <p className="ws-notice">Remote saves publish to the configured branch. Configure development directories in Dev. Add, Sync and Remove take effect immediately.</p>
        {retainedCaches.length > 0 && <div className="ws-notice" role="status"><div><strong>Workspace removed. Cached files were retained; delete manually if no longer needed:</strong><ul>{retainedCaches.map(path => <li key={path}><code>{path}</code></li>)}</ul></div></div>}
        {error && <p role="alert" className="ws-error">{error}</p>}
      </div><div className="dialog-footer"><button className="ws-primary" disabled={busy} onClick={onClose}>Done</button></div>
    </Dialog>
    {managing && <PresetRepoDialog key={managing.remoteId} workspace={managing} onClose={() => setManaging(null)} onSaved={() => { setManaging(null); setVersion(v => v + 1); void refresh(); }}/>}
    {removingRepository && <Dialog title="Remove failed repository" className="ws-workspace-dialog ws-delete-dialog" busy={busy} onClose={() => { setRemovingRepository(null); setError(''); }}>
      <div className="dialog-body ws-form"><p>Remove <strong>{removingRepository.repository.name}</strong> from <strong>{removingRepository.workspace.name}</strong>?</p><p>Other workspace associations, cached files and development mappings are retained.</p>{error && <p role="alert" className="ws-error">{error}</p>}</div>
      <div className="dialog-footer"><button disabled={busy} onClick={() => { setRemovingRepository(null); setError(''); }}>Cancel</button><button className="ws-danger-button" disabled={busy} onClick={() => void run(async () => { await service.removeRepositoryPreset(removingRepository.workspace.remoteId, removingRepository.input); setRemovingRepository(null); setVersion(v => v + 1); })}>{busy ? 'Removing…' : 'Remove repository'}</button></div>
    </Dialog>}
    {removing && <Dialog title="Remove workspace" className="ws-workspace-dialog" busy={busy} onClose={() => { setRemoving(null); setError(''); }}>
      <div className="dialog-body ws-form"><p>Remove <strong>{removing.name}</strong> from this machine’s Workspace list?</p><p className="ws-muted">Remote files, local drafts, history, caches and development mappings are retained. Add the same repository, branch and root directory again to restore your work.</p>{error && <p role="alert" className="ws-error">{error}</p>}</div>
      <div className="dialog-footer"><button disabled={busy} onClick={() => { setRemoving(null); setError(''); }}>Cancel</button><button className="ws-danger" disabled={busy} onClick={() => void run(async () => { const id = removing.remoteId; const removed = await service.removeCenter(id); setRetainedCaches(removed.retainedCachePaths); setRemoving(null); onRemoved(id); })}>{busy ? 'Removing…' : 'Remove workspace'}</button></div>
    </Dialog>}
  </>;
}
