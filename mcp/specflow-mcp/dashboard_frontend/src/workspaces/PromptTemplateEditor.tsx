import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Dialog } from '../components/Dialog';
import { workspaceApi as service, WorkspaceRequestError } from '../workspace-api';
import type { TemplateView, TemplatePublication } from '../../../src/workspace/template-schema';
import { usePromptNavigationGuard } from './use-prompt-navigation-guard';
import { TemplateChanges } from './TemplateChanges';
import { BLUEPRINT_DEFAULTS } from '../../../src/prompts/template-defaults';

const variables = [
  ['ticketId', 'The current ticket identifier.'], ['title', 'The current specification title.'],
  ['upstreamArtifact', 'The approved context from preceding stages.'], ['testCommand', 'The configured test command.'],
  ['buildCommand', 'The configured build command.'], ['testFramework', 'The configured test framework.'],
] as const;
export function validateTemplateDraft(content: string): string {
  if (!content.trim()) return 'Template must contain text.';
  if (new TextEncoder().encode(content).length > 128 * 1024) return 'Template must be at most 128 KiB.';
  const unknown = Array.from(content.matchAll(/\\?\{\{([^{}]+)\}\}/g)).filter(match => !match[0].startsWith('\\') && !variables.some(([name]) => name === match[1])).map(match => match[1]);
  return unknown.length ? 'Unknown template variable: ' + [...new Set(unknown)].join(', ') : '';
}
const Markdown = ({ content }: { content: string }) => <div className="md-body"><ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown></div>;

export function PromptTemplateEditor({ template, remoteId, workspaceName, onApplied }: { template: TemplateView; remoteId: string; workspaceName: string; onApplied(template: TemplateView): void }) {
  const [baseline, setBaseline] = useState(template);
  const [content, setContent] = useState(template.content);
  const [mode, setMode] = useState<'read' | 'edit' | 'preview'>('read');
  const [review, setReview] = useState<'save' | 'reset' | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [pending, setPending] = useState<{ requestId: string; publication?: TemplatePublication } | null>(null);
  const [notice, setNotice] = useState('');
  const textarea = useRef<HTMLTextAreaElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const selection = useRef({ start: template.content.length, end: template.content.length });
  const dirty = mode !== 'read' && content !== baseline.content || review === 'reset';
  const discard = () => { setMode('read'); setReview(null); setContent(baseline.content); setError(''); setConflict(false); };
  usePromptNavigationGuard(dirty, busy, discard);
  useEffect(() => {
    if (mode === 'read' && !review && !busy) { setBaseline(template); setContent(template.content); }
  }, [template, mode, review, busy]);
  useEffect(() => { if (mode === 'edit' && !review) textarea.current?.focus(); }, [mode, review]);
  const validation = validateTemplateDraft(content);
  const pendingId = pending?.requestId ?? template.pendingRequestId;
  const stale = template.templateDigest !== baseline.templateDigest;
  const cancel = () => {
    if (busy || dirty && !window.confirm('Discard unsaved template changes? Choose Cancel to keep editing.')) return;
    discard(); editButton.current?.focus();
  };
  const reload = async () => {
    if (sending.current) return;
    sending.current = true; setBusy(true);
    try {
      const values = await service.templates(remoteId);
      const latest = values.find(value => value.stageId === baseline.stageId);
      if (!latest) throw new Error('Stage template is no longer available.');
      // Keep the user's text, but require a fresh review against the new baseline.
      setBaseline(latest); onApplied(latest); setReview(null); setConflict(false); setError(''); setPending(null);
      setNotice('Latest baseline loaded. Your text is preserved; review the changes again.');
      if (review === 'reset') { setContent(latest.content); setMode('read'); } else setMode('edit');
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { sending.current = false; setBusy(false); }
  };
  const publish = async (retry = false) => {
    if (sending.current || !retry && (pendingId || conflict || !review)) return;
    const requestId = retry ? pendingId : crypto.randomUUID();
    if (!requestId) return;
    sending.current = true; setBusy(true); setError('');
    try {
      const operation = { requestId, expectedBlobs: baseline.expectedBlobs, templateDigest: baseline.templateDigest };
      const result = retry ? await service.retryTemplate(remoteId, baseline.stageId, requestId) : review === 'reset' ? await service.resetTemplate(remoteId, baseline.stageId, operation) : await service.saveTemplate(remoteId, baseline.stageId, { ...operation, content });
      if (result.publication.status !== 'applied') {
        setPending({ requestId: result.requestId, publication: result.publication });
        setError(result.publication.status === 'published' ? 'Published, awaiting workspace synchronization. Retry publication to finish applying this request.' : 'Publication is pending. Retry the frozen request to finish.');
        return;
      }
      const keepDraft = retry && mode !== 'read' && content !== result.template.content;
      onApplied(result.template); setBaseline(result.template); if (!keepDraft) setContent(result.template.content); setPending(null); setReview(null); setMode(keepDraft ? 'edit' : 'read'); setConflict(false);
      setNotice(remoteId === 'local' ? 'Template saved locally. It applies at the next Start.' : 'Template published. It applies at the next Start.'); requestAnimationFrame(() => editButton.current?.focus());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      if (e instanceof WorkspaceRequestError) {
        if (retry && e.status === 404) {
          // A lost connection may fail before the server prepares a receipt.
          // Verify this workspace and stage still exist, then reconcile pending
          // state from the server before permitting a newly reviewed request.
          try {
            const latest = (await service.templates(remoteId)).find(value => value.stageId === baseline.stageId);
            if (!latest) throw new Error('Stage template is no longer available.');
            onApplied(latest); setBaseline(latest);
            if (!latest.pendingRequestId) {
              setPending(null); setConflict(false); setReview(null); setError('');
              if (review === 'reset') { setContent(latest.content); setMode('read'); } else setMode('edit');
              setNotice('No pending publication was found. Your draft is preserved; review the changes again before publishing.');
            } else setPending({ requestId: latest.pendingRequestId, publication: latest.publication });
          } catch (reconciliationError) {
            setError(reconciliationError instanceof Error ? reconciliationError.message : String(reconciliationError));
          }
        }
        if (e.status === 409) { setConflict(true); if (e.publication?.status === 'conflict') setPending(null); }
        if (e.status === 503) setPending({ requestId: e.requestId ?? requestId, publication: e.publication });
        // A durable request from another tab is recovered only through retry.
        if (e.status === 409 && e.requestId && e.publication?.status !== 'conflict') setPending({ requestId: e.requestId, publication: e.publication });
      } else setPending({ requestId });
    } finally { sending.current = false; setBusy(false); }
  };
  const insert = (name: string) => {
    const { start, end } = selection.current;
    const token = '{{' + name + '}}';
    setContent(value => value.slice(0, start) + token + value.slice(end));
    selection.current = { start: start + token.length, end: start + token.length };
    setMode('edit');
    requestAnimationFrame(() => { textarea.current?.focus(); textarea.current?.setSelectionRange(start + token.length, start + token.length); });
  };
  const closeReview = () => { if (!busy) { setReview(null); if (mode !== 'read') setMode('edit'); } };
  const errors = <>{error && <div role="alert" className="ws-error">{error}</div>}{conflict && <button disabled={busy} onClick={() => void reload()}>Reload latest baseline</button>}</>;
  const pendingNotice = pendingId && <div className="ws-template-pending"><p>{(pending?.publication ?? template.publication)?.status === 'published' ? 'Published, awaiting synchronization.' : 'A publication is pending.'} Retry uses the previously confirmed request, without sending editor text.</p><button disabled={busy || conflict} onClick={() => void publish(true)}>{busy ? 'Publishing…' : 'Retry publication'}</button></div>;
  return <div className="ws-template-editor" aria-busy={busy}>
    {notice && <p role="status" className="ws-notice">{notice}</p>}
    {!review && <>{errors}{pendingNotice}</>}
    {mode === 'read' ? <><pre tabIndex={0}>{template.content}</pre><div className="ws-template-actions"><button ref={editButton} disabled={busy} onClick={() => { setBaseline(template); setContent(template.content); setMode('edit'); setError(''); setNotice(''); selection.current = { start: template.content.length, end: template.content.length }; }}>Edit template</button><button disabled={busy || !!pendingId || template.source === 'blueprint-default'} onClick={() => { setBaseline(template); setReview('reset'); setError(''); setConflict(false); }}>Reset to default</button></div></> : <>
      {stale && !conflict && <p role="status" className="ws-template-stale">The workspace template changed while you were editing. Your text is preserved. <button disabled={busy} onClick={() => void reload()}>Reload latest baseline</button></p>}
      <div className="ws-template-tabs" role="group" aria-label="Template view"><button aria-pressed={mode === 'edit'} disabled={busy} onClick={() => setMode('edit')}>Edit</button><button aria-pressed={mode === 'preview'} disabled={busy} onClick={() => setMode('preview')}>Preview</button></div>
      <div hidden={mode !== 'edit'}><label htmlFor={'template-' + template.stageId}>Template Markdown</label><textarea id={'template-' + template.stageId} ref={textarea} value={content} disabled={busy} spellCheck={false} aria-describedby={'template-help-' + template.stageId} onChange={event => setContent(event.target.value)} onSelect={event => { selection.current = { start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd }; }}/></div>
      {mode === 'preview' && <section aria-label="Template preview" className="ws-template-preview"><Markdown content={content}/></section>}
      <p id={'template-help-' + template.stageId} className="ws-prompts-note">Markdown preview keeps variables literal. Escape other systems’ examples with a backslash: <code>{'\\{{name}}'}</code>. Maximum 128 KiB; the server validates publication.</p>
      <fieldset disabled={busy}><legend>Insert a variable</legend><div className="ws-template-variables">{variables.map(([name, explanation]) => <div key={name}><button aria-label={'Insert ' + name} onClick={() => insert(name)}>{'{{' + name + '}}'}</button><small>{explanation}</small></div>)}</div></fieldset>
      {validation && <p role="alert" className="ws-error">{validation}</p>}
      <div className="ws-template-actions"><button disabled={busy} onClick={cancel}>Cancel</button><button className="ws-primary" disabled={busy || !!validation || !dirty || !!pendingId || conflict} onClick={() => { setReview('save'); setError(''); }}>Review changes</button></div>
    </>}
    {review && <Dialog title="Review template changes" onClose={closeReview} busy={busy} className="ws-workspace-dialog ws-template-review"><div className="ws-template-review-body">
      <dl><dt>Workspace</dt><dd>{workspaceName}</dd><dt>Stage</dt><dd>{baseline.stageId.toUpperCase()}</dd><dt>Target file</dt><dd><code>{baseline.path}</code></dd><dt>Scope</dt><dd>{['spec', 'requirements'].includes(baseline.stageId) ? 'Shared' : 'Dev'} · All business repositories in this workspace</dd><dt>Publication</dt><dd>{remoteId === 'local' ? 'Local Git history · no remote push' : 'Commit and push to the workspace configuration branch'}</dd></dl>
      <p>Changes apply at the next Start. Existing runs and approvals keep their current state.</p>
      {review === 'reset' && <p>Remove this workspace’s Markdown template and metadata, then use the built-in blueprint default.</p>}
      <TemplateChanges before={baseline.content} after={review === 'reset' ? BLUEPRINT_DEFAULTS[baseline.stageId] : content}/>
      {errors}{pendingNotice}
    </div><div className="dialog-footer ws-template-actions"><button disabled={busy} onClick={closeReview}>Back to editing</button><button data-autofocus className="ws-primary" disabled={busy || !!pendingId || conflict} onClick={() => void publish()}>{busy ? 'Publishing…' : remoteId === 'local' ? 'Save template locally' : 'Publish template'}</button></div></Dialog>}
  </div>;
}
