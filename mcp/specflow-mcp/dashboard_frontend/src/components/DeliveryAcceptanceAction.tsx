import { useEffect, useRef, useState } from 'react';
import type { JiraMilestonesState, DeliveryAcceptanceInput, JiraMilestoneJob } from '../../../src/workspace/jira-milestones';
import { workspaceApi } from '../workspace-api';
import { api } from '../api';
import { Dialog } from './Dialog';
import './jira-status.css';
const validEvidence = (value: string) => { try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password; } catch { return false; } };
export function DeliveryAcceptanceForm({ state, busy, onCancel, onSubmit, onRetry }: { state: JiraMilestonesState; busy: boolean; onCancel(): void; onSubmit(input: DeliveryAcceptanceInput): Promise<void>; onRetry(job: JiraMilestoneJob): Promise<void> }) {
  const [evidence, setEvidence] = useState<Record<string, string>>({}); const [accepted, setAccepted] = useState(false);
  useEffect(() => { setAccepted(false); }, [state.digest]);
  const current = state.acceptance?.current; const canAccept = !!state.binding && !state.unavailableReason && state.delivery.acceptanceEligible && !current;
  return <form onSubmit={event => { event.preventDefault(); if (busy || !canAccept || !accepted || state.delivery.repositories.some(repo => !validEvidence(evidence[repo.repoId] ?? ''))) return; void onSubmit({ expectedDigest: state.digest, requestId: crypto.randomUUID(), accepted: true, deliveries: state.delivery.repositories.map(repo => ({ repoId: repo.repoId, evidenceUrl: evidence[repo.repoId] })) }); }}>
    <div className="dialog-body ws-form">
      {current ? <><p>Human delivery acceptance recorded.</p>{state.acceptance!.deliveries.map(delivery => <a key={delivery.repoId} href={delivery.evidenceUrl} target="_blank" rel="noreferrer">Delivery evidence · {delivery.repoId}</a>)}</> : <>
        <p>Confirm delivery for every coding repository in this Workspace. DEPLOY and OPS document approvals alone do not complete the requirement.</p>
        {state.acceptance && <p role="alert">Earlier acceptance is outdated. Review the current delivery again.</p>}
        {state.unavailableReason && <p>{state.unavailableReason}</p>}
        {state.delivery.blockers.map(blocker => <p key={blocker}>{blocker}</p>)}
        {state.delivery.repositories.map(repo => <label key={repo.repoId} className="ws-delivery-evidence">Delivery evidence for {repo.name}{repo.blockers.length > 0 && <small>{repo.blockers.join(' ')}</small>}<input type="url" aria-label={'Delivery evidence for ' + repo.name} required placeholder="https://…" disabled={busy || !canAccept} value={evidence[repo.repoId] ?? ''} onChange={event => setEvidence(current => ({ ...current, [repo.repoId]: event.target.value }))} /><small>Approved BUILD: {repo.buildRunId ?? 'Pending'}</small></label>)}
        <label className="ws-delivery-confirm"><input type="checkbox" disabled={busy || !canAccept} checked={accepted} onChange={event => setAccepted(event.target.checked)} /><span>I confirm every listed repository is delivered and accept the requirement.</span></label>
      </>}
      {state.jobs.filter(job => job.milestone === 'done' && ['blocked', 'retryable', 'auth_required', 'uncertain'].includes(job.status)).map(job => <div key={job.id}><p>{job.error}</p>{job.status === 'uncertain' ? <p>Check Jira; this request will not be sent again.</p> : <button type="button" disabled={busy} onClick={() => void onRetry(job)}>{job.status === 'auth_required' ? 'Sign in and retry Jira update' : 'Retry Jira update'}</button>}</div>)}
    </div>
    <div className="dialog-footer"><button type="button" disabled={busy} onClick={onCancel}>{current ? 'Close' : 'Cancel'}</button>{!current && <button className="ws-primary" disabled={busy || !canAccept || !accepted || state.delivery.repositories.some(repo => !validEvidence(evidence[repo.repoId] ?? ''))}>Accept delivery and complete Jira</button>}</div>
  </form>;
}
export function DeliveryAcceptanceAction({ specId, version, active, disabled = false, onChange }: { specId: string; version: number; active: boolean; disabled?: boolean; onChange(): Promise<void> }) {
  const [state, setState] = useState<JiraMilestonesState>(); const [open, setOpen] = useState(false); const [loading, setLoading] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!active) return; const controller = new AbortController(); setLoading(true);
    workspaceApi.jiraMilestones(specId, controller.signal).then(value => { if (!controller.signal.aborted) { setState(value); setError(''); } }).catch(e => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Unable to load delivery acceptance.'); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [specId, version, active, open]);
  const run = async (action: () => Promise<void>) => {
    setBusy(true); setError(''); try { await action(); await onChange(); if (mounted.current) setOpen(false); }
    catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : 'Delivery acceptance failed.'); }
    finally { if (mounted.current) setBusy(false); }
  };
  if (!active || !open && (!state?.binding || state.unavailableReason || !state.delivery.acceptanceEligible)) return null;
  return <><button disabled={disabled || loading || busy} onClick={() => setOpen(true)}>{state?.acceptance?.current ? 'View delivery acceptance' : 'Final delivery acceptance'}</button>
    {open && <Dialog title="Final delivery acceptance" className="ws-workspace-dialog" busy={busy} onClose={() => setOpen(false)}>
      {error && <p role="alert" className="ws-error">{error}</p>}
      {state ? <DeliveryAcceptanceForm state={state} busy={busy || loading || disabled} onCancel={() => setOpen(false)} onSubmit={input => run(async () => { await workspaceApi.acceptDelivery(specId, input); })} onRetry={job => run(async () => { if (job.status === 'auth_required') await api.jiraAuthenticate(job.binding.profileId); await workspaceApi.retryJiraMilestone(specId, job.id); })} /> : <div className="dialog-body">Loading delivery evidence…</div>}
    </Dialog>}
  </>;
}
