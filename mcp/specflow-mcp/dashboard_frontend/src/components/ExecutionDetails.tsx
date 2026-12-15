import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { configurationLabel } from '../lib/agent-profiles';
import type { SpecFile } from '../types';

export function ExecutionDetails({ spec, next }: { spec: SpecFile; next: string | null }) {
  const [rect, setRect] = useState<DOMRect | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const id = useId();
  const open = rect !== null;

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

  const width = rect ? Math.min(720, window.innerWidth - 16) : 0;
  return <>
    <button type="button" ref={buttonRef} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => setRect(open ? null : buttonRef.current?.getBoundingClientRect() ?? null)}
      className="rounded-lg px-2 py-1 text-slate-600 hover:bg-blue-50">Execution details</button>
    {rect && createPortal(<div ref={popoverRef} id={id} role="dialog" aria-label="Execution details" tabIndex={-1}
      style={{ position: 'fixed', top: rect.bottom + 8, left: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)), width, maxHeight: Math.max(0, Math.min(480, window.innerHeight - rect.bottom - 16)), zIndex: 9999 }}
      className="glass rounded-xl shadow-xl p-3 text-xs text-slate-500 space-y-1 overflow-auto break-words">
      <p>{spec.workflow.workflowKind} · {spec.workflow.risk} risk · Retries: {spec.execution.retryCount}</p>
      {spec.automation?.profile && <p>Configuration: {configurationLabel(spec.automation.profile)}</p>}
      {spec.execution.lastSuccessfulStep && <p>Last successful step: {spec.execution.lastSuccessfulStep}</p>}
      {spec.automation?.worktreePath && <p className="break-all">Workspace: {spec.automation.worktreePath}</p>}
      {spec.automation?.threadId && <p className="break-all">Agent session: {spec.automation.threadId}</p>}
      {next && <p>{next}</p>}
      {spec.description && <p className="whitespace-pre-wrap pt-1"><strong>Description:</strong> {spec.description}</p>}
    </div>, document.body)}
  </>;
}
