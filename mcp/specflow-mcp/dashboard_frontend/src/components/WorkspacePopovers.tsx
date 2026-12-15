import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { workspaceApi } from '../workspace-api';
import type { FlowTarget, FlowView } from '../lib/workspace';

/** Button-anchored positioning and dismissal follow the original IDE popover. */
function WorkspacePopover({ label, title = label, disabled = false, className = '', children }: { label: string; title?: string; disabled?: boolean; className?: string; children: ReactNode }) {
  const [rect, setRect] = useState<DOMRect | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const id = useId();
  const open = rect !== null;
  useEffect(() => { if (disabled) setRect(null); }, [disabled]);
  useEffect(() => {
    if (!open) return;
    popoverRef.current?.focus({ preventScroll: true });
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!buttonRef.current?.contains(target) && !popoverRef.current?.contains(target)) setRect(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); setRect(null); buttonRef.current?.focus({ preventScroll: true }); }
    };
    const dismiss = () => setRect(null);
    const scroll = (event: Event) => { if (!popoverRef.current?.contains(event.target as Node)) dismiss(); };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', scroll, true);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', scroll, true);
    };
  }, [open]);
  const width = Math.min(560, window.innerWidth - 16);
  return <>
    <button type="button" ref={buttonRef} className={className} disabled={disabled} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setRect(open ? null : buttonRef.current?.getBoundingClientRect() ?? null)}>{label}</button>
    {rect && createPortal(<div ref={popoverRef} id={id} role="dialog" aria-modal="false" aria-label={title} tabIndex={-1} className="ws-popover" style={{ position: 'fixed', top: rect.bottom + 8, left: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)), width, maxHeight: Math.max(0, Math.min(520, window.innerHeight - rect.bottom - 16)), zIndex: 9999 }}>{children}</div>, document.body)}
  </>;
}

function IdeContext({ target, version }: { target: FlowTarget; version: number }) {
  const [context, setContext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [copying, setCopying] = useState(false);
  const [notice, setNotice] = useState('');
  const contextRef = useRef<HTMLTextAreaElement>(null);
  const requestVersion = useRef(0);
  useEffect(() => {
    const controller = new AbortController(); const request = ++requestVersion.current;
    setContext(null); setLoading(true); setError(''); setNotice(''); setCopying(false);
    workspaceApi.handoff(target, controller.signal).then(value => {
      if (!controller.signal.aborted && request === requestVersion.current) setContext(value.context);
    }).catch(error => { if (!controller.signal.aborted) setError(error.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); requestVersion.current++; };
  }, [target.specId, target.scope, target.repoId, version]);
  const copy = async () => {
    if (!context || loading || copying) return;
    const request = requestVersion.current; setCopying(true); setNotice('');
    try {
      await navigator.clipboard.writeText(context);
      if (request === requestVersion.current) setNotice('Context copied.');
    } catch {
      if (request === requestVersion.current) {
        contextRef.current?.focus({ preventScroll: true }); contextRef.current?.select();
        setNotice('Clipboard unavailable. Select and copy the context manually.');
      }
    } finally { if (request === requestVersion.current) setCopying(false); }
  };
  return <div className="ws-ide-context" aria-busy={loading}>
    <strong>Continue in IDE</strong>
    <p>Copy this text and send it to your IDE Agent to continue this ticket.</p>
    {loading && <p role="status">Loading context…</p>}
    {context !== null && <label>Context<textarea ref={contextRef} aria-label="IDE context" readOnly autoFocus value={context} rows={10} /></label>}
    {error && <p role="alert" className="ws-error">{error}</p>}
    <div className="ws-popover-actions"><button type="button" disabled={!context || loading || copying || !!error} onClick={() => void copy()}>Copy context</button></div>
    {notice && <p role="status">{notice}</p>}
  </div>;
}

export function WorkspaceIdeHandoff({ target, version, disabled }: { target: FlowTarget; version: number; disabled: boolean }) {
  return <WorkspacePopover label="Continue in IDE" title="Continue in IDE context" disabled={disabled}><IdeContext target={target} version={version} /></WorkspacePopover>;
}

export function WorkspaceExecutionDetails({ view, agentName, repositoryName, onHistory }: { view: FlowView | null; agentName: string; repositoryName?: string; onHistory: () => void }) {
  return <WorkspacePopover label="Execution details" className="ws-quiet" disabled={!view}>{view && <>
    <strong>Execution details</strong>
    <dl className="ws-execution-fields">{[
      ['Agent', view.execution.profile?.name ?? agentName],
      ['State', view.execution.status.replaceAll('_', ' ')],
      ['Stage', view.workflow.currentStageId.toUpperCase()],
      ['Phase', view.phase],
      ...(view.target.scope === 'dev' ? [['Repository', repositoryName ?? view.target.repoId]] : []),
      ['Directory', view.execution.cwd ?? view.mapping?.path ?? (view.execution.runId ? 'Not recorded for this execution' : 'Not started')],
      ['Spec ID', view.metadata.specId],
      ['Session', view.execution.sessionId ?? 'Not started'],
      ['PID', String(view.execution.runnerPid ?? view.execution.pid ?? '—')],
    ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    <p>Approving an artifact never starts the next Agent task.</p>
    {view.execution.error && <p role="alert" className="ws-error">{view.execution.error}</p>}
    <div className="ws-popover-actions"><button type="button" onClick={onHistory}>History</button></div>
  </>}</WorkspacePopover>;
}
