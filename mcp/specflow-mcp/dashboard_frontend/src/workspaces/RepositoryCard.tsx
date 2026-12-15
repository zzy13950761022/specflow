import type { CodingRepository } from '../../../src/workspace/config';
import { RetryIcon, TrashIcon } from '../components/icons';
import './RepositoryCard.css';

type Repository = Pick<CodingRepository, 'repoId' | 'name' | 'url' | 'syncStatus'>;
export function RepositoryCard({ repository, busy, onRetry, onRemove }: { repository: Repository; busy: boolean; onRetry(): void; onRemove(): void }) {
  const failed = repository.syncStatus === 'failed';
  return <article className="ws-repo-card" aria-label={repository.name}>
    <div className="ws-repo-card-heading"><h4>{repository.name}</h4>{failed && <div className="ws-repo-card-actions">
      <button type="button" disabled={busy} aria-label={'Retry initialization for ' + repository.name} title="Retry initialization" onClick={onRetry}><RetryIcon /></button>
      <button type="button" disabled={busy} className="ws-repo-remove" aria-label={'Remove ' + repository.name} title="Remove repository" onClick={onRemove}><TrashIcon /></button>
    </div>}</div>
    <p className="ws-mono">{repository.url}</p>
    {failed && <p role="status" className="ws-repo-failure">Initialization failed</p>}
    {repository.syncStatus === 'initializing' && <p role="status" className="ws-repo-initializing">Initializing…</p>}
  </article>;
}
