import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { type AgentSettings, type CreateSpecOptions } from '../types';
import { Dialog } from './Dialog';
import { newestAgentSettings } from '../lib/agent-settings';
import { useAgentModels } from '../lib/use-agent-models';
import { SelectDropdown } from './SelectDropdown';
import { workspaceApi, WorkspaceRequestError } from '../workspace-api';
import type { JiraSpecMatch } from '../../../src/workspace/jira-spec-conflict';

export function NewSpec({ activeRepo, onClose, onCreate, workspace = false, destination, settingsSnapshot }: {
  settingsSnapshot?: AgentSettings | null;
  workspace?: boolean;
  destination?: { value: string; options: Array<{ id: string; name: string }>; onChange(value: string): void };
  activeRepo: string; onClose: () => void;
  onCreate: (repoId: string, ticketId: string, title: string, options: CreateSpecOptions) => Promise<void>;
}) {
  const [ticketId, setTicketId] = useState('');
  const [description, setDescription] = useState('');
  const [jiraConfigured, setJiraConfigured] = useState(false);
  const [jiraAuthAvailable, setJiraAuthAvailable] = useState(false);
  const [jiraChecking, setJiraChecking] = useState(true);
  const [jiraNotice, setJiraNotice] = useState('');
  const [jiraAuthenticating, setJiraAuthenticating] = useState(false);
  const [jiraLoading, setJiraLoading] = useState(false);
  const [jiraError, setJiraError] = useState('');
  const [importedKey, setImportedKey] = useState('');
  const requestVersion = useRef(0);
  const descriptionRef = useRef('');
  const importedText = useRef('');
  const jiraKey = ticketId.trim().toUpperCase();
  const validJiraKey = /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(jiraKey);
  const [jiraSpecCheck, setJiraSpecCheck] = useState<{ key: string; status: 'checking' | 'ready' | 'failed'; existingSpecs: JiraSpecMatch[]; error?: string } | null>(null);
  const [jiraSpecRetry, setJiraSpecRetry] = useState(0);
  const currentJiraCheck = jiraSpecCheck?.key === jiraKey ? jiraSpecCheck : null;
  const jiraCreateBlocked = workspace && validJiraKey && (!currentJiraCheck || currentJiraCheck.status !== 'ready' || currentJiraCheck.existingSpecs.length > 0);
  const [workflowKind, setWorkflowKind] = useState<'standard' | 'bugfix' | 'documentation'>(workspace ? 'documentation' : 'standard');
  const [settings, setSettings] = useState<AgentSettings | null>(null);
  const displayModel = useAgentModels(settings?.profiles ?? [], 0);
  const defaultProfile = settings?.profiles.find((profile) => profile.id === settings.defaultProfileId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  useEffect(() => {
    if (!workspace || !validJiraKey) { setJiraSpecCheck(null); return; }
    let alive = true;
    const controller = new AbortController();
    setJiraSpecCheck({ key: jiraKey, status: 'checking', existingSpecs: [] });
    const timer = setTimeout(() => {
      workspaceApi.jiraSpecs(jiraKey, controller.signal).then(result => {
        if (alive) setJiraSpecCheck({ key: jiraKey, status: 'ready', existingSpecs: result.existingSpecs });
      }).catch(error => {
        if (alive) setJiraSpecCheck({ key: jiraKey, status: 'failed', existingSpecs: [], error: (error as Error).message });
      });
    }, 250);
    return () => { alive = false; clearTimeout(timer); controller.abort(); };
  }, [workspace, jiraKey, validJiraKey, jiraSpecRetry]);
  useEffect(() => {
    let alive = true;
    api.agentSettings().then((value) => { if (alive) setSettings(current => newestAgentSettings(current, value)); }).catch((e) => { if (alive) setSettingsError(e.message); });
    return () => { alive = false; requestVersion.current++; };
  }, []);
  useEffect(() => { if (settingsSnapshot) setSettings(current => newestAgentSettings(current, settingsSnapshot)); }, [settingsSnapshot]);
  useEffect(() => {
    let alive = true;
    setJiraConfigured(false); setJiraAuthAvailable(false); setJiraNotice('');
    if (!defaultProfile) { setJiraChecking(false); return; }
    setJiraChecking(true);
    api.jiraStatus().then(value => {
      if (!alive) return;
      if (value.profileId !== defaultProfile.id) {
        setJiraNotice('Default Agent changed. Reopen this dialog before importing from Jira.');
        return;
      }
      const ready = value.configured && !!value.authenticationAvailable;
      setJiraConfigured(ready); setJiraAuthAvailable(!!value.authenticationAvailable);
      setJiraNotice(value.message ?? (ready ? '' : 'Configure a Jira MCP server and HTTPS JIRA_BASE_URL in the default Agent.'));
    }).catch(error => { if (alive) setJiraNotice(error.message); })
      .finally(() => { if (alive) setJiraChecking(false); });
    return () => { alive = false; requestVersion.current++; };
  }, [defaultProfile?.id]);

  async function importJira(key: string, authenticateIfNeeded = false) {
    if (!defaultProfile || !jiraConfigured || !jiraAuthAvailable) return;
    const version = ++requestVersion.current;
    let authenticating = false;
    setJiraLoading(true); setJiraError('');
    try {
      let issue;
      try { issue = await api.jiraIssue(key, defaultProfile.id); }
      catch (error) {
        if (version !== requestVersion.current) return;
        if (!authenticateIfNeeded || !jiraAuthAvailable || !(error instanceof ApiError) || error.code !== 'AUTH_REQUIRED') throw error;
        authenticating = true; setJiraAuthenticating(true);
        await api.jiraAuthenticate(defaultProfile.id);
        if (version !== requestVersion.current) return;
        authenticating = false; setJiraAuthenticating(false);
        // Retry the original ticket once. Continued auth failures remain visible.
        issue = await api.jiraIssue(key, defaultProfile.id);
      }
      if (version !== requestVersion.current) return;
      const text = issue.summary + (issue.description ? String.fromCharCode(10, 10) + issue.description : '');
      importedText.current = text; descriptionRef.current = text;
      setDescription(text); setImportedKey(issue.key);
    } catch (error) {
      if (version === requestVersion.current) setJiraError(error instanceof ApiError && error.code === 'AUTH_REQUIRED'
        ? 'Jira authentication is required. Check the configured MCP credentials, then retry.'
        : (error as Error).message);
    } finally {
      if (authenticating) setJiraAuthenticating(false);
      if (version === requestVersion.current) setJiraLoading(false);
    }
  }
  useEffect(() => {
    if (!jiraConfigured || jiraAuthenticating || !validJiraKey || jiraCreateBlocked || descriptionRef.current.trim()) return;
    const version = requestVersion.current;
    const timer = setTimeout(() => { if (version === requestVersion.current && !descriptionRef.current.trim()) void importJira(jiraKey); }, 600);
    return () => clearTimeout(timer);
  }, [jiraKey, jiraConfigured, jiraCreateBlocked]);
  function changeTicket(value: string) {
    setError(null);
    requestVersion.current++; setJiraLoading(false); setJiraError(''); setImportedKey('');
    if (descriptionRef.current === importedText.current) { setDescription(''); descriptionRef.current = ''; }
    importedText.current = ''; setTicketId(value);
  }
  function changeDescription(value: string) {
    requestVersion.current++; setJiraLoading(false); setImportedKey('');
    descriptionRef.current = value; setDescription(value);
  }
  async function create(event: React.FormEvent) {
    event.preventDefault();
    if (busy || jiraLoading || jiraAuthenticating || jiraCreateBlocked || !ticketId.trim() || !description.trim() || !defaultProfile) return;
    const summary = description.trim().split(/\r?\n/)[0].replace(/^#{1,6}\s+/, '').trim();
    const title = Array.from(summary).slice(0, 120).join('') || ticketId.trim();
    setBusy(true); setError(null);
    try {
      await onCreate(activeRepo, ticketId.trim(), title.trim(), { description: description.trim() || undefined, workflowKind, risk: 'normal', autoChecks: false, autoRun: true, ...(workspace ? { agentProfileId: defaultProfile.id } : {}) });
    } catch (e) {
      if (workspace && e instanceof WorkspaceRequestError && e.code === 'JIRA_SPEC_ALREADY_EXISTS' && e.existingSpecs?.length) {
        setJiraSpecCheck({ key: jiraKey, status: 'ready', existingSpecs: e.existingSpecs });
      } else setError((e as Error).message);
    }
    finally { setBusy(false); }
  }
  return (
    <Dialog title={workspace ? "Create specification" : "Create Spec"} className={workspace ? "ws-workspace-dialog ws-create-dialog" : ""} onClose={onClose} busy={busy}>
      <form onSubmit={create}>
        <div className="dialog-body">
        <fieldset disabled={busy} className="p-6 grid grid-cols-1 sm:grid-cols-2 gap-4">
          <label className="field">Ticket ID<input required data-autofocus value={ticketId} onChange={(e) => changeTicket(e.target.value)} placeholder="TICKET-123" /></label>
          <div className="field">Workflow type<SelectDropdown label="Workflow type" className="w-full" disabled={busy} value={workflowKind} onSelect={(value) => setWorkflowKind(value as typeof workflowKind)} options={[{ value: 'standard', label: 'Standard feature', disabled: workspace, description: workspace ? 'Coming soon' : undefined }, { value: 'bugfix', label: 'Bug fix', disabled: workspace, description: workspace ? 'Coming soon' : undefined }, { value: 'documentation', label: 'Documentation only' }]} />{workflowKind === 'documentation' && <small className="text-slate-500">SPEC → REQUIREMENTS → DESIGN. Ends after design approval; no code implementation.</small>}</div>
          {workspace && validJiraKey && <div className="sm:col-span-2 text-sm" role={currentJiraCheck?.status === 'failed' ? 'alert' : 'status'}>
            {!currentJiraCheck || currentJiraCheck.status === 'checking' ? <p>Checking for an existing Jira specification…</p> : currentJiraCheck.status === 'failed' ? <>
              <p>Could not check existing Jira specifications: {currentJiraCheck.error}</p>
              <button type="button" disabled={busy} onClick={() => setJiraSpecRetry(value => value + 1)}>Retry Jira check</button>
            </> : currentJiraCheck.existingSpecs.length > 0 ? <>
              <p>{currentJiraCheck.existingSpecs.length === 1 ? 'Jira ' + jiraKey + ' already has a specification: ' + currentJiraCheck.existingSpecs[0].title : currentJiraCheck.existingSpecs.length + ' specifications already use Jira ' + jiraKey + '. No new specification will be created.'}</p>
              <a className="text-blue-700 underline" href={currentJiraCheck.existingSpecs.length === 1 ? '/specs/' + encodeURIComponent(currentJiraCheck.existingSpecs[0].specId) : '/?q=' + encodeURIComponent(jiraKey)}>{currentJiraCheck.existingSpecs.length === 1 ? 'Open existing specification' : 'View existing specifications'}</a>
            </> : null}
          </div>}
          <div className="sm:col-span-2 flex flex-wrap items-center gap-2">
            <button type="button" disabled={!defaultProfile || jiraChecking || !jiraConfigured || !jiraAuthAvailable || busy || jiraLoading || jiraAuthenticating || !validJiraKey} onClick={() => void importJira(jiraKey, true)} className="rounded-lg border border-blue-200 px-3 py-1.5 text-xs disabled:opacity-50">{jiraAuthenticating ? 'Checking connection…' : description.trim() ? 'Replace from Jira' : 'Load from Jira'}</button>
            {jiraAuthenticating && <span role="status" className="text-xs text-slate-500">Checking the configured Jira connection on the Dashboard host…</span>}
            {jiraAuthenticating ? null : jiraChecking ? <span role="status" className="text-xs text-slate-500">Checking Jira integration…</span> : !jiraConfigured ? <>
              {jiraNotice && <span className="text-xs text-slate-500">{jiraNotice}</span>}
            </> : jiraLoading ? <span role="status" className="text-xs text-slate-500">Loading Jira ticket…</span> : importedKey ? <span role="status" className="text-xs text-emerald-700">Imported {importedKey} from Jira. You can edit the requirements below.</span> : <span className="text-xs text-slate-500">An empty description is filled automatically from the Ticket ID.</span>}
          </div>
          {jiraError && <p role="alert" className="text-sm text-orange-700 sm:col-span-2">{jiraError} You can also enter the description manually.</p>}
          <label className="field sm:col-span-2">Description<textarea aria-label="Description" required maxLength={30000} rows={5} value={description} onChange={(e) => changeDescription(e.target.value)} placeholder="Start with a short summary, then describe the requirements and acceptance criteria…" /></label>
          {destination && <div className="field sm:col-span-2">Workspace<SelectDropdown label="Remote repository" value={destination.value} onSelect={destination.onChange} disabled={busy} options={destination.options.map(option => ({ value: option.id, label: option.name }))}/></div>}
          <p className="text-xs text-slate-500 sm:col-span-2">The first line becomes the title. Work starts in Dashboard; use Continue in IDE whenever you need to switch.</p>
          {!defaultProfile && <p className="text-sm text-slate-600 sm:col-span-2">Set a default Agent in Agent settings using the gear in the header before creating a spec.</p>}
          {settingsError && <p role="alert" className="text-sm text-red-600 sm:col-span-2">Could not load execution configurations: {settingsError}. Reopen this dialog to retry.</p>}
          {defaultProfile && <div className="sm:col-span-2"><dl className="grid grid-cols-2 gap-2"><div><dt>Agent</dt><dd>{defaultProfile.name} · {displayModel(defaultProfile)}</dd></div><div><dt>Language</dt><dd>{settings?.language === 'zh-CN' ? 'Chinese' : 'English'}</dd></div></dl><p className="text-xs text-slate-500">Change these defaults in Agent settings. Language changes apply on the next Start; running tasks and existing drafts keep their language.</p></div>}
        </fieldset>
      </div>
        <div className="dialog-footer bg-white border-t border-blue-100 flex flex-wrap justify-end gap-3 px-6 py-4">
          {error && <p role="alert" className="text-sm text-red-600 w-full">{error}</p>}
          <button type="button" disabled={busy} onClick={onClose} className="rounded-lg px-4 py-2 text-sm hover:bg-blue-50">Cancel</button>
          <button type="submit" disabled={busy || jiraLoading || jiraAuthenticating || jiraCreateBlocked || !ticketId.trim() || !description.trim() || !defaultProfile} className="joule-gradient rounded-lg px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{busy ? 'Creating…' : 'Create & Start'}</button>
        </div>
      </form>
    </Dialog>
  );
}
