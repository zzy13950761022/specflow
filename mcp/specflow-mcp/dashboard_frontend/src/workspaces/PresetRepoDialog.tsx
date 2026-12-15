import { useEffect, useState } from 'react';
import { Dialog } from '../components/Dialog';
import { workspaceApi as service, WorkspaceRequestError } from '../workspace-api';
import { repositoryName, repositoryUrlIdentity, validRepositoryUrl } from '../../../src/workspace/repository-url';

export interface WorkspaceDestination { remoteId: string; name: string; branch: string; rootDir: string }
type Snapshot = Awaited<ReturnType<typeof service.repositoryPresets>>;
type SaveRequest = Parameters<typeof service.addRepositoryPreset>[1];

export function PresetRepoDialog({ workspace, onClose, onSaved }: { workspace: WorkspaceDestination; onClose(): void; onSaved(): void }) {
  const [urlsText, setUrlsText] = useState('');
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [frozen, setFrozen] = useState<SaveRequest | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [conflict, setConflict] = useState(false);
  const accept = (value: Snapshot) => {
    setSnapshot(value); setFrozen(value.pending);
    // An ordinary late GET must not replace text the user has already entered.
    if (value.pending) setUrlsText(('urls' in value.pending ? value.pending.urls : [value.pending.url]).join('\n'));
  };
  useEffect(() => {
    const controller = new AbortController();
    service.repositoryPresets(workspace.remoteId, controller.signal).then(value => { if (!controller.signal.aborted) accept(value); }).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [workspace.remoteId]);
  async function reload() {
    setBusy(true); setError('');
    try {
      if (workspace.remoteId !== 'local') { const sync = await service.syncWorkspaceSpecs(workspace.remoteId); if (sync.status === 'failed') throw new Error(sync.error); }
      accept(await service.repositoryPresets(workspace.remoteId)); setConflict(false);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function save() {
    if (!snapshot || busy) return;
    if (!urls.length || validationError) return;
    const input = frozen ?? { urls, expectedBlob: snapshot.expectedBlob, requestId: crypto.randomUUID() };
    setFrozen(input); setBusy(true); setError('');
    try { await service.addRepositoryPreset(workspace.remoteId, input); onSaved(); }
    catch (e) {
      setError((e as Error).message); setConflict(/conflict|changed/i.test((e as Error).message));
      try {
        const current = await service.repositoryPresets(workspace.remoteId); accept(current);
        // A missing acknowledgement may follow a successful push. Retain the original identity.
        if (!current.pending && (!(e instanceof WorkspaceRequestError) || e.status >= 500)) setFrozen(input);
      } catch { /* The request remains frozen until its result can be resolved. */ }
    } finally { setBusy(false); }
  }
  const local = workspace.remoteId === 'local';
  const path = (workspace.rootDir === '.' ? '' : workspace.rootDir + '/') + 'coding-repositories.json';
  const entries = urlsText.split(/\r?\n/).map((url, index) => ({ url: url.trim(), line: index + 1 })).filter(entry => entry.url);
  const urls = entries.map(entry => entry.url);
  const invalid = entries.find(entry => !validRepositoryUrl(entry.url) || repositoryName(entry.url).length > 100);
  const duplicate = new Set(urls.map(repositoryUrlIdentity)).size !== urls.length;
  const validationError = invalid ? 'Line ' + invalid.line + ': enter a valid Git repository URL.' : urls.length > 100 ? 'Add at most 100 repositories at a time.' : duplicate ? 'Duplicate repository URLs. Keep each repository once.' : '';
  return <Dialog title="Add business repositories" className="ws-workspace-dialog" onClose={onClose} busy={busy}><form onSubmit={e => { e.preventDefault(); void save(); }}>
    <div className="dialog-body ws-form"><p className="ws-intro">Add business repositories to <strong>{workspace.name}</strong>.</p>
      <div className="ws-preset-target"><span>{local ? 'Local Git history · no remote push' : 'Branch: ' + workspace.branch}</span><code>{path}</code></div>
      <label>Repository URLs<textarea data-autofocus required rows={5} aria-label="Repository URLs" aria-describedby="repo-urls-help" value={urlsText} disabled={busy || !!frozen} onChange={e => setUrlsText(e.target.value)} placeholder={"https://github.com/team/service.git\nhttps://github.com/team/service-mfe.git"} /></label>
      <p id="repo-urls-help" className="ws-muted">Enter one URL per line. Repository names are generated from the URLs.</p>
      {validationError && <p role="alert" className="ws-error">{validationError}</p>}
      {urls.length > 0 && !validationError && <div className="ws-repository-preview"><strong>{urls.length} {urls.length === 1 ? 'repository' : 'repositories'} to add</strong><ul>{urls.map((url, index) => <li key={index}><span>{repositoryName(url)}</span><code>{url}</code></li>)}</ul></div>}
      {snapshot && <p className="ws-muted">{snapshot.repositories.length} existing business repositories will be preserved.</p>}
      <p className="ws-muted">{local ? 'Save creates a local Git configuration commit.' : 'Save commits and pushes the preset to this Workspace branch. Teammates can Sync to receive it.'} Map your development directory later in Dev.</p>
      {frozen && <p className="ws-notice">This batch is retained. Retry it to confirm the result before adding more repositories.</p>}
      {snapshot?.pendingRemoval && <p className="ws-notice">A repository removal is pending. Finish it in Remote settings before adding repositories.</p>}
      {error && <p role="alert" className="ws-error">{error}</p>}
      {(conflict || !snapshot) && <button type="button" disabled={busy} onClick={() => void reload()}>Sync and reload</button>}
    </div><div className="dialog-footer"><button type="button" disabled={busy} onClick={onClose}>Cancel</button><button type="submit" className="ws-primary" disabled={busy || !snapshot || !!snapshot.pendingRemoval || conflict || !urls.length || !!validationError}>{busy ? 'Saving…' : frozen ? 'Retry save' : local ? 'Save locally' : 'Save to workspace'}</button></div>
  </form></Dialog>;
}
