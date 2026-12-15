import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import type { HandoffContext, SpecFile } from '../types';

export function IdeHandoff({ repoId, spec }: { repoId: string; spec: SpecFile }) {
  const [handoff, setHandoff] = useState<HandoffContext | null>(null);
  const [rect, setRect] = useState<DOMRect | null>(null);
  const [loading, setLoading] = useState(false);
  const [copying, setCopying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const contextRef = useRef<HTMLTextAreaElement>(null);
  const requestVersion = useRef(0);
  const popoverId = useId();
  const open = rect !== null;

  useEffect(() => {
    if (!open) return;
    let alive = true;
    const version = ++requestVersion.current;
    setLoading(true); setError(null); setCopying(false); setNotice('');
    api.handoff(repoId, spec.ticketId).then(value => {
      if (alive && version === requestVersion.current) setHandoff(value);
    }).catch(error => { if (alive) setError(error.message); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; requestVersion.current++; };
  }, [open, repoId, spec.ticketId, spec.updatedAt]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!buttonRef.current?.contains(target) && !popoverRef.current?.contains(target)) setRect(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); setRect(null); buttonRef.current?.focus(); }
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

  async function copyContext() {
    if (!handoff || loading || copying) return;
    const version = requestVersion.current;
    setCopying(true); setNotice('');
    try {
      await navigator.clipboard.writeText(handoff.context);
      if (version === requestVersion.current) setNotice('Context copied.');
    } catch {
      if (version === requestVersion.current) {
        contextRef.current?.focus(); contextRef.current?.select();
        setNotice('Clipboard unavailable. Select and copy the context manually.');
      }
    } finally { if (version === requestVersion.current) setCopying(false); }
  }

  const width = rect ? Math.min(560, window.innerWidth - 16) : 0;
  return <>
    <button type="button" ref={buttonRef} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? popoverId : undefined}
      onClick={() => {
        if (open) { setRect(null); return; }
        setHandoff(null); setError(null); setNotice(''); setCopying(false); setLoading(true);
        setRect(buttonRef.current?.getBoundingClientRect() ?? null);
      }}
      className="bg-white border border-blue-200 rounded-lg px-3 py-1.5 text-xs hover:bg-blue-50">Continue in IDE</button>
    {rect && createPortal(<div ref={popoverRef} id={popoverId} role="dialog" aria-label="Continue in IDE context" aria-busy={loading}
      style={{ position: 'fixed', top: rect.bottom + 8, left: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)), width, maxHeight: Math.max(0, window.innerHeight - rect.bottom - 16), zIndex: 9999 }}
      className="glass rounded-xl shadow-xl p-3 flex flex-col gap-3 overflow-auto">
      {loading && <p role="status" className="text-xs text-slate-500">Loading context…</p>}
      {handoff && <label className="field min-h-0">Context<textarea aria-label="IDE context" ref={contextRef} autoFocus readOnly value={handoff.context} rows={8} className="w-full min-h-0 resize-none font-mono" /></label>}
      {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
      <button type="button" disabled={!handoff || loading || copying || !!error} onClick={() => void copyContext()}
        className="self-end shrink-0 bg-white border border-blue-200 rounded-lg px-3 py-1.5 text-xs hover:bg-blue-50 disabled:opacity-50">Copy context</button>
      {notice && <p role="status" className="text-xs text-blue-700">{notice}</p>}
    </div>, document.body)}
  </>;
}
