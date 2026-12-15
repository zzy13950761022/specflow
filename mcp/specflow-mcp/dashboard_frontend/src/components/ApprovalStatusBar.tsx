import { SpinnerIcon } from './icons';
import type { FlowView } from '../lib/workspace';
import './approval-status.css';

type Intent = FlowView['pendingApprovals'][number];

export function ApprovalStatusBar({ pendingApprovals, busy, retryDisabled, onRetry }: {
  pendingApprovals: Intent[];
  busy: boolean;
  retryDisabled: boolean;
  onRetry(eventId: string): void;
}) {
  const entries: Array<Intent | undefined> = pendingApprovals.length ? pendingApprovals : busy ? [undefined] : [];
  return <>{entries.map(intent => {
    const failed = !busy && intent?.status === 'failed';
    const signing = /Commits must have verified signatures|Git commit signing failed/i.test(intent?.error ?? '');
    return <section key={intent?.eventId ?? 'approving'} className={'ws-approval-status' + (failed ? ' ws-approval-status--failed' : '')} role={failed ? 'alert' : 'status'}>
      <span className={'ws-approval-icon' + (busy ? ' ws-approval-spinner' : '')} aria-hidden="true">
        {busy ? <SpinnerIcon /> : failed ? '!' : 'i'}
      </span>
      <div className="ws-approval-copy"><strong>{busy ? 'Approving…' : failed ? 'Approval failed' : 'Approval pending'}</strong>
        <p>{busy ? 'Non-English drafts need to be translated for the archive. This may take some time.' : signing ? 'GitHub requires verified commit signatures. Configure Git signing for this Workspace, then retry the same approval.' : failed ? 'Approval is waiting for publication. Resolve the publication error, then retry the same approval.' : 'This approval is waiting to finish. Retry to resume publication.'}</p>
        {!busy && intent && <><p>Jira comments are sent after publication succeeds.</p>{intent.error && <details><summary>Publication error details</summary><pre className="ws-pre">{intent.error}</pre></details>}</>}
      </div>
      {!busy && intent && <button className="ws-outline-button" disabled={retryDisabled} onClick={() => onRetry(intent.eventId)}>Retry approval</button>}
    </section>;
  })}</>;
}
