import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, NavLink, Navigate, Outlet, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { remarkHideHostReferences } from './lib/remark-host-references';
import { api, connectWs } from './api';
import { workspaceApi as service, WorkspaceRequestError } from './workspace-api';
import { prepareStart } from './lib/start-request';
import { presentImplementationReport } from './lib/implementation-report';
import { buildRevisionComment, buildReviewComments } from './lib/revision-comment';
import { canStart, filterSpecs, type FlowTarget, type FlowView, type WorkspaceSpec } from './lib/workspace';
import { Dialog } from './components/Dialog';
import { JiraStatusBadge } from './components/JiraStatusBadge';
import { DeliveryAcceptanceAction } from './components/DeliveryAcceptanceAction';
import { AgentSettingsDialog } from './components/AgentSettingsDialog';
import { SelectDropdown } from './components/SelectDropdown';
import { StageTimeline } from './components/StageTimeline';
import { ImplementationReportContent } from './components/ImplementationReportContent';
import { ReviewableContent, type ReviewComment } from './components/ReviewableContent';
import { ExecutionProgress } from './components/ExecutionProgress';
import { ApprovalStatusBar } from './components/ApprovalStatusBar';
import { WorkspaceExecutionDetails, WorkspaceIdeHandoff } from './components/WorkspacePopovers';
import { STAGE_LABELS, type AgentSettings, type StageId } from './types';
import { PromptTemplateGroups } from './workspaces/PromptTemplateGroups';
import { useRefreshQueue } from './lib/use-refresh-queue';
import { RemoteSettings } from './workspaces/RemoteSettings';
import { PromptTemplateEditor } from './workspaces/PromptTemplateEditor';
import { Gear, ChevronIcon, Icon } from './components/icons';
import { newestAgentSettings } from './lib/agent-settings';
import { TranslationStatus } from './components/TranslationStatus';
import { ArchivedVersionSwitch, type ArchivedVersion } from './components/ArchivedVersionSwitch';
import { NewSpec } from './components/NewSpec';
import './workspace.css';
import './workspaces/layout.css';
import './workspaces/template-review.css';

type Centers = Awaited<ReturnType<typeof service.centers>>;
type Repositories = Awaited<ReturnType<typeof service.repositories>>;
type Snapshot = Awaited<ReturnType<typeof service.spec>>;
type ArtifactView = Awaited<ReturnType<typeof service.artifact>>;
type Reports = Awaited<ReturnType<typeof service.reports>>;
const Context = createContext<{ centers: Centers; repositories: Repositories; specs: WorkspaceSpec[]; openCreate(): void; settings: AgentSettings | null; runner: boolean; version: number; specVersions: Record<string, number>; refresh(target?: FlowTarget): Promise<void>; syncWorkspaces(): Promise<void>; syncing: boolean } | null>(null);
const useWorkspace = () => useContext(Context)!;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const Markdown = ({ children }: { children: string }) => <div className="md-body"><ReactMarkdown remarkPlugins={[remarkGfm, remarkHideHostReferences]}>{children}</ReactMarkdown></div>;
const Card = ({ children, className = '' }: { children: ReactNode; className?: string }) => <section className={'glass ws-card ' + className}>{children}</section>;
const Badge = ({ children, tone = '' }: { children: ReactNode; tone?: string }) => <span className={'ws-badge ' + tone}><span aria-hidden="true" />{children}</span>;

function WorkspaceReport({ content, renderSummary }: { content: string; renderSummary?: (content: string) => ReactNode }) {
  const report = presentImplementationReport(content);
  return <div className="ws-report-content">{renderSummary ? renderSummary(report.summary) : <Markdown>{report.summary}</Markdown>}{report.files.length > 0 && <section><h3>File changes</h3><div className="ws-contract ws-file-table"><table><thead><tr><th>File</th><th>Change</th></tr></thead><tbody>{report.files.map(file => <tr key={file}><td className="ws-mono">{file}</td><td><Badge tone="blue">Changed</Badge></td></tr>)}</tbody></table></div></section>}<details><summary>Technical details · source changes, fingerprint and logs</summary><ImplementationReportContent content={content} /></details></div>;
}

function AgentSelect({ value, onSelect, disabled = false }: { value: string; onSelect(value: string): void; disabled?: boolean }) {
  const { settings } = useWorkspace();
  return <SelectDropdown label="Execution Agent" value={value || settings?.defaultProfileId || null} onSelect={onSelect} disabled={disabled} placeholder="Choose a local Agent" options={(settings?.profiles ?? []).map(profile => ({ value: profile.id, label: profile.name, description: profile.agent + (profile.model ? ' · ' + profile.model : '') }))} />;
}

export function WorkspaceDashboard() {
  const location = useLocation(), navigate = useNavigate();
  useLayoutEffect(() => { window.scrollTo({ top: 0, behavior: 'auto' }); }, [location.pathname]);
  const [notice, setNotice] = useState('');
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const [centers, setCenters] = useState<Centers>([]);
  const [repositories, setRepositories] = useState<Repositories>([]);
  const [specs, setSpecs] = useState<WorkspaceSpec[]>([]);
  const [settings, setSettings] = useState<AgentSettings | null>(null);
  const [runner, setRunner] = useState(false);
  const [version, setVersion] = useState(0);
  const [specVersions, setSpecVersions] = useState<Record<string, number>>({});
  const [workspaceError, setWorkspaceError] = useState('');
  const [settingsError, setSettingsError] = useState('');
  const [syncError, setSyncError] = useState('');
  const [syncing, setSyncing] = useState(false);
  const syncController = useRef<AbortController>();
  const [dialog, setDialog] = useState<'agent' | 'remote' | 'create' | null>(null);
  const [menu, setMenu] = useState(false);
  const settingsRef = useRef<HTMLDivElement>(null);
  const firstSettingsItemRef = useRef<HTMLButtonElement>(null);
  const { schedule, flush } = useRefreshQueue<string>(async (keys, signal) => {
    const global = keys.has('*');
    try {
      const requests = [
        service.list(signal), global ? service.centers(signal) : undefined,
        global ? service.repositories(signal) : undefined, global ? service.runner(signal) : undefined,
      ] as const;
      const results = await Promise.allSettled(requests);
      if (signal.aborted) return;
      const [list, remoteCenters, codingRepos, availability] = results;
      if (list.status === 'fulfilled') setSpecs(list.value);
      setWorkspaceError(results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => message(result.reason)).join('; '));
      if (global) {
        if (remoteCenters.status === 'fulfilled' && remoteCenters.value) setCenters(remoteCenters.value);
        if (codingRepos.status === 'fulfilled' && codingRepos.value) setRepositories(codingRepos.value);
        if (availability.status === 'fulfilled' && availability.value) setRunner(availability.value.available);
        setVersion(v => v + 1);
      } else setSpecVersions(current => { const next = { ...current }; keys.forEach(id => { next[id] = (next[id] ?? 0) + 1; }); return next; });
    } catch (e) { if (!signal.aborted) setWorkspaceError(message(e)); }
  });
  const refresh = useCallback((target?: FlowTarget) => flush(target?.specId ?? '*'), [flush]);
  const syncWorkspaces = useCallback(async () => {
    if (syncController.current) return;
    const controller = new AbortController(); syncController.current = controller;
    setSyncing(true); setSyncError('');
    try {
      const { results } = await service.syncSpecs(controller.signal);
      if (!controller.signal.aborted) setSyncError(results.filter(result => result.status === 'failed').map(result =>
        (centers.find(center => center.remoteId === result.remoteId)?.name ?? result.remoteId) + ': ' + result.error
      ).join('; '));
    } catch (error) { if (!controller.signal.aborted) setSyncError(message(error)); }
    finally {
      if (!controller.signal.aborted) {
        await refresh();
        if (!controller.signal.aborted) setSyncing(false);
      }
      if (syncController.current === controller) syncController.current = undefined;
    }
  }, [centers, refresh]);
  useEffect(() => () => syncController.current?.abort(), []);
  const refreshAgentSettings = useCallback(async () => {
    try { const incoming = await api.agentSettings(); setSettings(current => newestAgentSettings(current, incoming)); setSettingsError(''); }
    catch (e) { setSettingsError(message(e)); }
  }, []);
  useEffect(() => {
    void Promise.all([refresh(), refreshAgentSettings()]);
    return connectWs(event => { if (event.type === 'agents.settings.updated') { void refreshAgentSettings(); schedule('*'); } if (event.type === 'workspace.updated') schedule(event.target?.specId ?? '*'); }, () => schedule('*'));
  }, [refresh, refreshAgentSettings, schedule]);
  useEffect(() => {
    if (!menu) return;
    firstSettingsItemRef.current?.focus();
    const closeOutside = (event: PointerEvent) => { if (!settingsRef.current?.contains(event.target as Node)) setMenu(false); };
    const closeKeyboard = (event: KeyboardEvent) => { if (event.key === 'Escape') { setMenu(false); settingsButtonRef.current?.focus(); } };
    document.addEventListener('pointerdown', closeOutside, true);
    window.addEventListener('keydown', closeKeyboard);
    return () => { document.removeEventListener('pointerdown', closeOutside, true); window.removeEventListener('keydown', closeKeyboard); };
  }, [menu]);
  return <Context.Provider value={{ centers, repositories, specs, settings, runner, version, specVersions, refresh, syncWorkspaces, syncing, openCreate: () => setDialog('create') }}>
    <div className="ws-app ws-ui">
      <header className="ws-header">
        <Link to="/" className="ws-brand"><span aria-hidden="true">✦</span>Specflow</Link>
        <nav aria-label="Main navigation"><Link className={location.pathname.startsWith('/prompts') ? '' : 'active'} to="/">Specifications</Link><NavLink to="/prompts">Prompts</NavLink></nav>
        <div className="ws-header-actions">
          <div className="ws-settings" ref={settingsRef}><button ref={settingsButtonRef} aria-controls="workspace-settings-menu" aria-expanded={menu} aria-haspopup="menu" onClick={() => setMenu(!menu)}><Gear/><span>Settings</span><ChevronIcon className="ws-chevron" strokeWidth={2.7}/></button>{menu && <div id="workspace-settings-menu" className="ws-menu" role="menu" aria-label="Settings"><button ref={firstSettingsItemRef} role="menuitem" aria-label="Agent settings" onClick={() => { setMenu(false); setDialog('agent'); }}><span aria-hidden="true">⚙</span><span>Agent settings<small>Default execution agent</small></span></button><button role="menuitem" aria-label="Remote settings" onClick={() => { setMenu(false); setDialog('remote'); }}><span aria-hidden="true">⇄</span><span>Remote settings<small>Repositories & synchronization</small></span></button></div>}</div>
        </div>
      </header>
      <main className="ws-main">{notice && <p role="status" className="ws-notice">{notice}</p>}{syncError && <p role="alert" className="ws-error">Refresh failed: {syncError}</p>}{(workspaceError || settingsError) && <div role="alert" className="ws-error">{workspaceError || settingsError}<button onClick={() => void Promise.all([refresh(), refreshAgentSettings()])}>Retry</button></div>}<Outlet /></main>
    </div>
    {dialog === 'agent' && <AgentSettingsDialog onClose={() => setDialog(null)} onSaved={value => { setSettings(current => newestAgentSettings(current, value)); setSettingsError(''); void refresh(); }} />}
    {dialog === 'remote' && <RemoteSettings centers={centers} refresh={refresh} onClose={() => setDialog(null)} onRemoved={id => { const current = specs.find(spec => spec.remoteId === id && location.pathname.startsWith('/specs/' + encodeURIComponent(spec.specId))); if (current) navigate('/', { replace: true }); setNotice('Workspace removed. Add the same repository, branch and root directory again to restore local work.'); }} />}
    {dialog === 'create' && <CreateSpecification onClose={() => setDialog(null)} />}
  </Context.Provider>;
}

function ListSharedStatus({ row }: { row: WorkspaceSpec }) {
  const failedApproval = row.shared.pendingApprovals?.some(intent => intent.status === 'failed');
  const state = row.missing ? { label: 'Missing remotely', tone: 'red' } : failedApproval ? { label: 'Approval failed', tone: 'red' } : row.shared.pendingApprovals?.length ? { label: 'Approval pending', tone: 'amber' } : row.shared.completed ? { label: 'Complete', tone: 'green' } : ({ waiting_review: { label: 'Pending review', tone: 'amber' }, ready: { label: 'Awaiting Start', tone: 'blue' }, running: { label: 'Agent running', tone: 'blue' }, failed: { label: 'Execution failed', tone: 'red' }, interrupted: { label: 'Interrupted', tone: 'amber' }, completed: { label: 'Complete', tone: 'green' } })[row.shared.execution.status];
  return <div className="ws-row-status">
    <span className={'ws-list-status ' + state.tone}><span aria-hidden="true" />{state.label}</span>
    <div className="ws-mini" role="img" aria-label={row.shared.workflow.stages.map(stage => stage.id.toUpperCase() + ': ' + (stage.skipped ? 'skipped' : stage.gate.status.replaceAll('_', ' '))).join(', ')}>
      {row.shared.workflow.stages.map(stage => <span key={stage.id} className={'ws-mini-step ' + (stage.skipped ? 'skipped' : stage.gate.status === 'approved' ? 'done' : stage.id === row.shared.workflow.currentStageId ? 'current' : '')} />)}
      <span>{row.shared.completed ? 'SPEC + REQ' : row.shared.workflow.currentStageId.toUpperCase()}</span>
    </div>
  </div>;
}

export function Specifications() {
  const { specs, centers, openCreate, syncWorkspaces, syncing } = useWorkspace();
  const boardLocation = useLocation();
  const [params, setParams] = useSearchParams();
  const search = params.get('q') ?? '', status = params.get('status') ?? 'all', sort = params.get('sort') ?? 'created';
  const change = (key: string, value: string) => { const next = new URLSearchParams(params); next.set(key, value); setParams(next, { replace: true }); };
  const rows = filterSpecs(specs, search, status, sort);
  return <div className="ws-board">
    {boardLocation.state?.workspaceRemoved && <p role="status" className="ws-notice">This workspace was removed. Add it again in Remote settings to restore local work.</p>}
    <div className="ws-page-heading"><div><h1>Specifications</h1><p>Shared specifications and repository development, in one place.</p></div><div className="ws-actions"><button className="ws-refresh" disabled={syncing} aria-busy={syncing} onClick={() => void syncWorkspaces()}><Icon name="sync"/>{syncing ? 'Refreshing…' : 'Refresh'}</button><button className="ws-primary" disabled={syncing} onClick={openCreate}>＋ Create specification</button></div></div>
    <Card className="ws-toolbar"><input type="search" aria-label="Search specifications" placeholder="Search specifications…" value={search} onChange={e => change('q', e.target.value)}/><SelectDropdown label="Status filter" value={status} onSelect={value => change('status', value)} options={[{ value: 'all', label: 'All statuses' }, { value: 'waiting_review', label: 'Pending review' }, { value: 'ready', label: 'Awaiting Start' }, { value: 'running', label: 'Agent running' }, { value: 'completed', label: 'Complete' }, { value: 'failed', label: 'Failed' }]}/><SelectDropdown label="Sort specifications" value={sort} onSelect={value => change('sort', value)} options={[{ value: 'created', label: 'Newest first' }, { value: 'title', label: 'Title A–Z' }, { value: 'updated', label: 'Recently updated' }, { value: 'ticket', label: 'Ticket ID' }]}/><small>{rows.length} specifications</small></Card>
    <div className="ws-list-label" aria-hidden="true"><span>Specification</span><span>Shared workflow</span><span>Delivery</span></div>
    <section className="ws-spec-list" aria-label="Specifications list">
      {rows.map(row => { const path = '/specs/' + encodeURIComponent(row.specId); return <article className="ws-spec-row" key={row.specId}>
        <Link className="ws-spec-main" to={path}>
          <div className="ws-spec-info"><strong className="ws-spec-ticket">{row.metadata.ticketId}</strong><h2>{row.metadata.title}</h2><div className="ws-spec-meta"><span className={'ws-center-tag ' + (row.remoteId === 'local' ? 'local' : '')}>{row.remoteId === 'local' ? 'local' : centers.find(center => center.remoteId === row.remoteId)?.name ?? row.remoteId}</span><span className="ws-context" title={row.shared.workflow.sharedVersion}>{row.shared.workflow.sharedVersion ? 'Shared context ' + row.shared.workflow.sharedVersion.slice(0, 8) : 'Shared context not approved'}</span></div></div>
          <ListSharedStatus row={row}/>
        </Link>
        <div className="ws-delivery"><Link className="ws-dev-link" aria-label={row.metadata.workflowKind === 'documentation' ? 'Design' : 'Dev'} to={path + '/dev'}><Icon name="code" size={15}/>{row.metadata.workflowKind === 'documentation' ? 'Design' : 'Dev'}<span title="Repositories complete">{row.devCompleted}/{row.devTotal}</span></Link><Link className="ws-test-link" to={path + '/e2e'}><Icon name="test" size={15}/>E2E Test</Link></div>
      </article>; })}
      {!rows.length && <p className="ws-empty ws-card" role="status">No specifications match this view.</p>}
    </section><div className="ws-list-foot"><span>{rows.length} specifications in this view</span><span>Includes local and enabled workspaces</span></div>
  </div>;
}

function CreateSpecification({ onClose }: { onClose(): void }) {
  const { centers, refresh, settings } = useWorkspace(); const navigate = useNavigate();
  const [remote, setRemote] = useState('local');
  useEffect(() => { if (remote !== 'local' && !centers.some(center => center.remoteId === remote)) setRemote('local'); }, [centers, remote]);
  return <NewSpec activeRepo="" workspace settingsSnapshot={settings} destination={{ value: remote, options: [{ id: 'local', name: 'local' }, ...centers.map(center => ({ id: center.remoteId, name: center.name }))], onChange: setRemote }} onClose={onClose} onCreate={async (_repo, ticketId, title, options) => {
    const spec = await service.create({ ticketId, title, description: options.description, workflowKind: options.workflowKind, remoteId: remote, autoRun: true, profileId: options.agentProfileId });
    await refresh({ specId: spec.specId, scope: 'shared' }); onClose(); navigate('/specs/' + encodeURIComponent(spec.specId));
  }}/>;
}

export function WorkspacePrompts() {
  const { centers, version } = useWorkspace();
  const [params, setParams] = useSearchParams();
  const remote = params.get('remoteId') || 'local';
  const allStages: StageId[] = ['spec', 'requirements', 'design', 'develop', 'test', 'build', 'deploy', 'ops', 'e2e_design'];
  const selectedStage = params.get('stage') as StageId;
  const stage = allStages.includes(selectedStage) ? selectedStage : null;
  const [templates, setTemplates] = useState<Awaited<ReturnType<typeof service.templates>>>([]), [error, setError] = useState(''), [loading, setLoading] = useState(true);
  const [templateRemote, setTemplateRemote] = useState(remote);
  const visibleTemplates = templateRemote === remote ? templates : [];
  const change = (key: string, value: string) => { const next = new URLSearchParams(params); if (value) next.set(key, value); else next.delete(key); if (key === 'remoteId') next.delete('stage'); setParams(next, { replace: true }); };
  useEffect(() => {
    if (!version) return;
    const controller = new AbortController(); setError(''); setLoading(true);
    service.templates(remote, controller.signal).then(value => { if (!controller.signal.aborted) { setTemplates(value); setTemplateRemote(remote); } }).catch(e => { if (!controller.signal.aborted) setError(message(e)); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [remote, version]);
  useEffect(() => { if (version && remote !== 'local' && !centers.some(center => center.remoteId === remote)) { const next = new URLSearchParams(params); next.set('remoteId', 'local'); setParams(next, { replace: true }); } }, [centers, remote, version]);
  const sourceLabel = { 'repo-curated': 'Curated', 'repo-draft': 'Draft', 'blueprint-default': 'Blueprint default' };
  return <div className="ws-prompts">
    <div className="ws-prompts-heading"><span className="ws-eyebrow">Your workspace</span><h1>Prompt templates</h1><p>Review and edit the stage prompts defined by each workspace.</p></div>
    <Card className="ws-prompts-toolbar">
      <div className="ws-prompts-center"><span>Workspace</span><SelectDropdown label="Workspace" value={remote} onSelect={value => change('remoteId', value)} options={[{ value: 'local', label: 'local' }, ...centers.map(item => ({ value: item.remoteId, label: item.name }))]} /></div>
      <div><p>Workspace presets are preferred over blueprint defaults.</p><p className="ws-prompts-note">{templates.length} stage templates · Shared across this workspace’s business repos. Changes apply at the next Start after explicit publication.</p></div>
    </Card>
    {error && <div role="alert" className="ws-error">{error}</div>}<section aria-label="Stage prompt templates">
      {visibleTemplates.length ? <PromptTemplateGroups templates={visibleTemplates} renderTemplate={template => {
        const expanded = stage === template.stageId;
        const panelId = 'ws-prompt-' + template.stageId;
        return <article className="ws-prompt-entry" key={template.stageId}>
          <button className="ws-prompt-toggle" aria-expanded={expanded} aria-controls={panelId} onClick={() => change('stage', expanded ? '' : template.stageId)}>
            <span className="ws-prompt-stage">{STAGE_LABELS[template.stageId]}</span>
            <span className={'ws-prompt-badge ' + template.source}><span aria-hidden="true" />{sourceLabel[template.source]}</span>
            <span className="ws-prompt-scope">{['spec', 'requirements'].includes(template.stageId) ? 'Shared' : template.stageId === 'e2e_design' ? 'E2E Test' : 'Dev'}</span>
            <span className="ws-prompt-chevron" aria-hidden="true"><ChevronIcon direction={expanded ? 'up' : 'down'} /></span>
          </button>
          <div id={panelId} className="ws-prompt-content" role="region" aria-label={STAGE_LABELS[template.stageId] + ' prompt'} hidden={!expanded}>
            <div className="ws-prompt-source"><code>{template.source === 'blueprint-default' ? 'Blueprint default' : template.path}</code><span>{template.source === 'blueprint-default' ? 'Built-in stage prompt' : 'Workspace preset'}</span></div>
            {expanded && <PromptTemplateEditor key={remote + ':' + template.stageId} template={template} remoteId={remote} workspaceName={remote === 'local' ? 'local' : centers.find(item => item.remoteId === remote)?.name ?? remote} onApplied={value => setTemplates(current => current.map(item => item.stageId === value.stageId ? value : item))}/>}
          </div>
        </article>;
      }} /> : <p className="ws-empty" role="status">{loading ? 'Loading prompt templates…' : 'No prompt templates available.'}</p>}
    </section>
    <p className="ws-prompts-note ws-prompts-footer">Default prompt content comes from the existing templates. Workspace presets are loaded from rootDir/prompt-templates.</p>
  </div>;
}

export function WorkspaceTestRedirect() {
  const { specId = '' } = useParams();
  const { search } = useLocation();
  return <Navigate replace to={'/specs/' + encodeURIComponent(specId) + '/e2e' + search} />;
}

function ApprovalHistory({ target }: { target: FlowTarget }) {
  const { settings } = useWorkspace();
  const [history, setHistory] = useState<Awaited<ReturnType<typeof service.history>> | null>(null);
  const [document, setDocument] = useState<Awaited<ReturnType<typeof service.historyArtifact>> | null>(null);
  const [selected, setSelected] = useState<{ commit: string; stageId: string; attempt: number } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { let alive = true; service.history(target).then(value => { if (alive) setHistory(value); }).catch(e => { if (alive) setError(message(e)); }); return () => { alive = false; }; }, [target.specId, target.scope, target.repoId]);
  useEffect(() => {
    let alive = true; setDocument(null); setError('');
    if (selected) service.historyArtifact(target, selected.commit, 'artifacts/' + selected.stageId + '.md').then(value => { if (alive) setDocument(value); }).catch(e => { if (alive) setError(message(e)); });
    return () => { alive = false; };
  }, [target.specId, target.scope, target.repoId, selected, settings?.language]);
  return <><p>Approved versions are read from Git. Draft comments remain on this machine.</p>
    {!history ? <p>Loading history…</p> : <>{history.approvals.length ? history.approvals.map(entry => <div className="ws-preset" key={entry.eventId}><button onClick={() => setSelected({ commit: entry.commit, stageId: entry.stageId, attempt: 0 })}>View {entry.stageId.toUpperCase()} revision {entry.revision}</button><code>{entry.commit.slice(0, 12)}</code></div>) : <p>No approved versions yet.</p>}
    {history.localComments.map((entry, index) => <div className="ws-preset" key={index}><strong>{entry.stageId.toUpperCase()} · revision {entry.revision} · {entry.verdict}</strong><p>{entry.comment}</p></div>)}</>}
    {error && <p role="alert">{error}</p>}{document?.content && <><TranslationStatus source="archived" translation={document.translation} original={document.content} onRetry={() => setSelected(current => current && ({ ...current, attempt: current.attempt + 1 }))} /><Markdown>{document.localized?.content ?? document.content}</Markdown></>}
  </>;
}

export function WorkspaceDetail({ dev = false, e2e = false }: { dev?: boolean; e2e?: boolean }) {
  const { specId = '', repoId } = useParams(); const { centers, repositories, version: globalVersion, specVersions, refresh, settings } = useWorkspace(); const navigate = useNavigate(); const [params, setParams] = useSearchParams();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null); const [view, setView] = useState<FlowView | null>(null); const [artifact, setArtifact] = useState<ArtifactView | null>(null); const [reports, setReports] = useState<Reports>([]); const [selectedReport, setSelectedReport] = useState<string | null>(null);
  const [approvalOperation, setApprovalOperation] = useState<{ routeKey: string } | null>(null);
  const [profile, setProfile] = useState(''); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const [pickingDirectory, setPickingDirectory] = useState(false);
  const [flowError, setFlowError] = useState('');
  const [artifactError, setArtifactError] = useState('');
  const [originalArtifact, setOriginalArtifact] = useState<ArtifactView | null>(null);
  const [originalReports, setOriginalReports] = useState<Reports>([]);
  const [originalArtifactError, setOriginalArtifactError] = useState('');
  const [artifactPending, setArtifactPending] = useState(false);
  const [reportsPending, setReportsPending] = useState(false);
  const [readingVersion, setReadingVersion] = useState<{ key: string; value: ArchivedVersion }>({ key: '', value: 'translated' });
  const [inlineDraft, setInlineDraft] = useState<{ key: string; comments: ReviewComment[] }>({ key: '', comments: [] });
  const [historyDisclosure, setHistoryDisclosure] = useState({ key: '', expanded: false });
  const [reviewKey, setReviewKey] = useState<string | null>(null);
  const [modal, setModal] = useState<'map' | 'revise' | 'reject' | 'reopen' | 'bulk' | 'history' | null>(null); const [comment, setComment] = useState(''); const [directory, setDirectory] = useState('');
  const scope = dev ? 'dev' : e2e ? 'e2e' : 'shared'; const routeKey = specId + ':' + scope + ':' + (repoId ?? ''); const currentRoute = useRef(routeKey); currentRoute.current = routeKey;
  const approvalBusy = approvalOperation?.routeKey === routeKey;
  const attempts = useRef(new Set<string>());
  const target: FlowTarget | null = dev ? repoId ? { specId, scope: 'dev', repoId } : null : e2e ? { specId, scope: 'e2e' } : { specId, scope: 'shared' };
  const executionView = view?.target.specId === specId && view.target.scope === scope && view.target.repoId === target?.repoId ? view : undefined;
  const documentOnly = (view?.metadata ?? snapshot?.metadata)?.workflowKind === 'documentation';
  const selected = (params.get('stage') as StageId | null) ?? view?.workflow.currentStageId;
  const stage = view?.workflow.stages.find(item => item.id === selected) ?? view?.currentStage;
  const selection = routeKey + ':' + params.toString() + ':' + selectedReport + ':' + (settings?.language ?? 'en');
  const currentSelection = useRef(selection); currentSelection.current = selection;
  const currentModal = useRef(modal); currentModal.current = modal;
  const selectStage = (id: StageId) => { const next = new URLSearchParams(params); next.set('stage', id); setParams(next, { replace: true }); };
  const version = globalVersion + (specVersions[specId] ?? 0);
  const [loadedVersion, setLoadedVersion] = useState(-1);
  useEffect(() => { setView(null); setLoadedVersion(-1); setArtifact(null); setReports([]); setSelectedReport(null); setError(''); setFlowError(''); setModal(null); setBusy(false); setPickingDirectory(false); setApprovalOperation(null); }, [routeKey]);
  useEffect(() => { setSnapshot(null); }, [specId]);
  useEffect(() => { if (snapshot && globalVersion > 0 && snapshot.remoteId !== 'local' && !centers.some(center => center.remoteId === snapshot.remoteId)) navigate('/', { replace: true, state: { workspaceRemoved: true } }); }, [snapshot, centers, globalVersion, navigate]);
  useEffect(() => {
    const controller = new AbortController();
    service.spec(specId, controller.signal).then(result => { if (!controller.signal.aborted) setSnapshot(result); }).catch(e => { if (!controller.signal.aborted) setError(message(e)); });
    return () => controller.abort();
  }, [specId, version]);
  useEffect(() => {
    const controller = new AbortController(); const key = routeKey;
    if (target) service.flow(target, controller.signal).catch(async e => {
      if (controller.signal.aborted || target.scope === 'shared' || (target.scope === 'dev' && attempts.current.has(key)) || message(e) !== 'Flow not found') throw e;
      attempts.current.add(key); return target.scope === 'e2e' ? service.ensureE2e(specId) : service.ensureDev(specId, target.repoId);
    }).then(result => { if (!controller.signal.aborted) { setView(result); setLoadedVersion(version); setFlowError(''); } }).catch(e => { if (!controller.signal.aborted) setFlowError(message(e)); });
    return () => controller.abort();
  }, [routeKey, version]);
  useEffect(() => {
    // Wait for the refreshed flow before reading its stage artifacts/reports.
    if (loadedVersion !== version) return;
    const controller = new AbortController();
    if (target && stage?.artifact) {
      setArtifactError(''); setOriginalArtifactError(''); setArtifactPending(true);
      service.artifact(target, stage.id, controller.signal).then(result => { if (!controller.signal.aborted) setArtifact(result); }).catch(e => { if (!controller.signal.aborted) setArtifactError(message(e)); }).finally(() => { if (!controller.signal.aborted) setArtifactPending(false); });
      if (settings?.language && settings.language !== 'en' && stage.gate.status === 'approved') {
        service.artifact(target, stage.id, controller.signal, 'en').then(result => { if (!controller.signal.aborted) setOriginalArtifact(result); }).catch(e => { if (!controller.signal.aborted) setOriginalArtifactError(message(e)); });
      }
    }
    if (target && stage?.id === 'develop') {
      setReportsPending(true);
      const acceptReports = (result: Reports, original = false) => { if (!controller.signal.aborted) { if (original) setOriginalReports(result); else setReports(result); setSelectedReport(current => current === '' || result.some(report => report.subtaskId === current) ? current : result[0]?.subtaskId ?? null); } };
      service.reports(target, controller.signal).then(result => acceptReports(result)).catch(e => { if (!controller.signal.aborted) setError(message(e)); }).finally(() => { if (!controller.signal.aborted) setReportsPending(false); });
      if (settings?.language && settings.language !== 'en') service.reports(target, controller.signal, 'en').then(result => acceptReports(result, true)).catch(e => { if (!controller.signal.aborted) setError(message(e)); });
    }
    return () => controller.abort();
  }, [routeKey, stage?.id, stage?.revision, stage?.artifact?.path, version, loadedVersion, view?.phase, settings?.language]);
  // Keep an open annotation editor mounted during refreshes of the same revision.
  useEffect(() => { setArtifact(null); setReports([]); setOriginalArtifact(null); setOriginalReports([]); setArtifactError(''); setOriginalArtifactError(''); }, [routeKey, stage?.id, stage?.revision, view?.phase]);
  useEffect(() => { setReadingVersion({ key: '', value: 'translated' }); }, [routeKey, stage?.id, stage?.revision, view?.phase, selectedReport, settings?.language]);
  const perform = async (action: () => Promise<FlowView | void>, advance = false) => {
    const key = routeKey, selectedAtStart = selection, modalAtStart = modal; setBusy(true); setError('');
    try { const result = await action(); if (currentRoute.current === key && currentSelection.current === selectedAtStart) { if (result) { setView(result); if (advance) selectStage(result.workflow.currentStageId); } if (currentModal.current === modalAtStart) setModal(null); } await refresh(target ?? undefined); }
    catch (e) { if (currentRoute.current === key && currentSelection.current === selectedAtStart) setError(message(e)); await refresh(target ?? undefined); }
    finally { if (currentRoute.current === key) setBusy(false); }
  };
  const performApproval = async (action: () => Promise<FlowView | void>, advance = true) => {
    const operation = { routeKey }; setApprovalOperation(operation);
    try { await perform(action, advance); }
    finally { setApprovalOperation(current => current === operation ? null : current); }
  };
  const decision = () => ({ jiraBindingVersion: view?.jiraComments?.binding?.version, stageId: stage!.id, expectedRevision: stage!.revision, expectedPhase: view!.phase, expectedDigest: artifact?.digest, profileId: profile || undefined, comment });
  const start = async () => {
    const key = 'specflow:start:' + routeKey;
    const input = prepareStart(sessionStorage, key, { stageId: stage!.id, expectedRevision: stage!.revision, expectedPhase: view!.phase, profileId: profile || undefined }, () => crypto.randomUUID());
    try { const result = await service.action(target!, 'start', input); sessionStorage.removeItem(key); return result; }
    catch (error) { if (error instanceof WorkspaceRequestError && error.status < 500) sessionStorage.removeItem(key); throw error; }
  };
  const availableReports = reports.length ? reports : originalReports;
  const report = availableReports.find(item => item.subtaskId === selectedReport);
  const reviewReport = (verdict: 'approved' | 'rejected' | 'needs_revision', reviewComment = comment) => (verdict === 'approved' ? performApproval : perform)(() => service.review(target!, report!.subtaskId, { jiraBindingVersion: view?.jiraComments?.binding?.version, expectedReviewId: report!.review.id, expectedRevision: stage!.revision, codeFingerprint: report!.review.codeFingerprint, expectedDigest: report!.digest, verdict, comment: reviewComment, profileId: profile || undefined }), true);
  const repos = repositories.filter(repo => snapshot?.remoteId === 'local' || centers.find(center => center.remoteId === snapshot?.remoteId)?.codingRepoIds.includes(repo.repoId));
  const publicationPending = !!view?.pendingApprovals.length;
  const publicationErrorShown = view?.pendingApprovals.some(intent => intent.error && error.includes(intent.error));
  const executionBlocked = !!view && (publicationPending || view.sharedStale || view.missing || !!view.conflict || (dev && !view.mapping?.valid));
  const active = !!stage && stage.id === view?.workflow.currentStageId;
  const reportReview = active && stage?.id === 'develop' && view?.phase === 'reports';
  const currentReportReview = stage?.subtasks?.find(task => task.id === selectedReport)?.review;
  const artifactSource = artifact && !artifactPending && artifact.translation.language === settings?.language ? artifact.source : originalArtifact?.source;
  const archivedReading = reportReview && selectedReport !== ''
    ? report?.source === 'archived' || (!report && currentReportReview?.status === 'approved')
    : stage?.gate.status === 'approved' && !!stage.artifact && artifactSource !== 'draft';
  const showVersionSwitch = !!settings?.language && settings.language !== 'en' && archivedReading;
  const readingKey = [routeKey, stage?.id, stage?.revision, view?.phase, reportReview ? selectedReport : 'artifact', settings?.language].join(':');
  const selectedVersion = readingVersion.key === readingKey ? readingVersion.value : 'translated';
  const readTranslated = showVersionSwitch && selectedVersion === 'translated';
  const displayedArtifact = showVersionSwitch && !readTranslated ? originalArtifact ?? artifact : artifact;
  const artifactLoading = !displayedArtifact || (readTranslated && (artifactPending || artifact?.translation.language !== settings?.language));
  const artifactReadError = showVersionSwitch && !readTranslated ? displayedArtifact ? '' : originalArtifactError : artifactError;
  const artifactTranslationFailed = readTranslated && !artifactLoading && artifact?.translation.status === 'failed';
  const artifactText = readTranslated ? artifact?.localized?.content ?? artifact?.content : displayedArtifact?.content;
  const displayedReport = showVersionSwitch && !readTranslated ? originalReports.find(item => item.subtaskId === selectedReport) ?? report : report;
  const reportLoading = readTranslated && (reportsPending || report?.translation.language !== settings?.language);
  const reportTranslationFailed = readTranslated && report?.translation.status === 'failed';
  const reportLocalized = readTranslated ? report?.localized : undefined;
  const pendingReport = reportReview && report?.review.status === 'pending_review' && !report.sourceChanged && report.review.id === currentReportReview?.id;
  const pendingArtifact = active && stage?.gate.status === 'pending_review' && artifact?.stageId === stage.id && artifact?.revision === stage.revision && artifact?.phase === view?.phase && !!artifact?.digest;
  const reviewDigest = reportReview ? report?.digest : artifact?.digest;
  const annotationKey = reviewDigest && stage ? [routeKey, stage.id, stage.revision, view?.phase, reportReview ? report?.subtaskId + ':' + currentReportReview?.id : 'artifact', reviewDigest].join(':') : null;
  const inlineComments = annotationKey === inlineDraft.key ? inlineDraft.comments : [];
  const revisionComment = buildRevisionComment(inlineComments, comment);
  const reviewReady = !!executionView && loadedVersion === version && !stage?.stale && !!annotationKey && (reportReview ? !!pendingReport : pendingArtifact) && !busy && !executionBlocked && view?.execution.status !== 'running';
  const canSubmitReview = reviewReady && reviewKey === annotationKey;
  useEffect(() => { setInlineDraft({ key: '', comments: [] }); setComment(''); setModal(current => current === 'revise' ? null : current); }, [routeKey, stage?.id, stage?.revision, view?.phase, selectedReport]);
  const openReview = (kind: 'revise' | 'reject') => { setComment(''); setReviewKey(annotationKey); setModal(kind); };
  const historyKey = [routeKey, stage?.id, stage?.revision].join(':');
  const reviewable = (children: ReactNode) => <ReviewableContent key={annotationKey ?? 'loading'} enabled={reviewReady} comments={inlineComments} historyExpanded={historyDisclosure.key === historyKey && historyDisclosure.expanded} onHistoryExpandedChange={expanded => setHistoryDisclosure({ key: historyKey, expanded })} historyComments={!reportReview && stage?.gate.status !== 'approved' && displayedArtifact?.stageId === stage?.id && displayedArtifact?.revision === stage?.revision ? displayedArtifact?.historyComments ?? [] : []} onChange={comments => { if (annotationKey) setInlineDraft({ key: annotationKey, comments }); }}>{children}</ReviewableContent>;
  const annotations = inlineComments;
  const removeAnnotation = (id: string) => { if (annotationKey) setInlineDraft({ key: annotationKey, comments: inlineComments.filter(item => item.id !== id) }); };
  const renderReviewMarkdown = (content: string) => reviewable(<Markdown>{content}</Markdown>);
  const openHistory = () => { if (target) setModal('history'); };
  const agentName = (executionView?.execution.runId || executionView?.execution.progress) && executionView.execution.profile ? executionView.execution.profile.name : settings?.profiles.find(item => item.id === (profile || settings.defaultProfileId))?.name ?? view?.execution.profile?.name ?? 'No Agent selected';
  const stageName = stage ? STAGE_LABELS[stage.id] : e2e ? 'test design' : 'DESIGN';
  const aiLabel = active && view?.execution.status === 'running' ? 'running' : stage?.aiStatus.replaceAll('_', ' ') ?? 'not started';
  const gateLabel = stage?.skipped ? 'skipped' : stage?.gate.status === 'not_ready' ? active ? view?.execution.status === 'running' ? 'Agent running' : 'awaiting Start' : 'not ready' : publicationPending ? 'publication pending' : active && approvalBusy && stage?.gate.status === 'pending_review' ? 'approving' : stage?.gate.status.replaceAll('_', ' ') ?? 'not started';
  const gateTone = stage?.gate.status === 'approved' ? 'green' : stage?.gate.status === 'pending_review' ? 'amber' : 'blue';
  const docTitle = e2e ? 'test design' : stage?.id === 'requirements' ? 'Requirements & shared contract' : dev ? { design: 'Repository implementation design', develop: 'Development delivery plan', test: 'Test report', build: 'Build report', deploy: 'Deployment checklist', ops: 'Operational readiness' }[stage?.id as 'design'] : snapshot?.metadata.title;
  const reopen = () => { setComment(''); setModal('reopen'); };
  const repositoryMapping = view?.mapping ?? repos.find(repo => repo.repoId === repoId)?.mapping;
  const openMapping = () => { setDirectory(repositoryMapping?.path ?? ''); setModal('map'); };
  const browseDirectory = async () => {
    const key = routeKey; setPickingDirectory(true); setError('');
    try {
      const { path } = await service.pickDirectory();
      if (currentRoute.current === key && path) setDirectory(path);
    } catch (e) { if (currentRoute.current === key) setError(message(e)); }
    finally { if (currentRoute.current === key) setPickingDirectory(false); }
  };
  const needsMapping = dev && !!repoId && !!repositoryMapping && !repositoryMapping.valid;
  const reportActions = pendingReport && <div className="ws-report-actions"><button className="ws-danger" disabled={busy || executionBlocked} onClick={() => openReview('reject')}>Reject</button><button className="ws-revise-button" disabled={busy || executionBlocked} onClick={() => openReview('revise')}>Revise{annotations.length > 0 && <span className="ws-revision-count" aria-hidden="true">{annotations.length}</span>}</button><button className="ws-primary" disabled={busy || executionBlocked} onClick={() => void reviewReport('approved')}>Approve & next</button></div>;
  const footerDescription = approvalBusy ? 'Approval is in progress.' : publicationPending ? 'Approval is waiting for publication. Resolve the error and use Retry approval.' : view?.execution.status === 'running' ? 'Agent execution is in progress. Review becomes available when the complete artifact is ready.' : executionBlocked ? dev && !view?.mapping?.valid ? 'Map a local directory before any Dev execution.' : 'Review the shared context before continuing.' : view?.execution.status === 'completed' ? e2e ? 'E2E test design is approved.' : documentOnly ? dev ? 'Documentation complete for this repository.' : 'Shared documents approved. Continue to repository DESIGN.' : 'This workflow is complete.' : reportReview ? 'Review each implementation report before entering TEST.' : pendingArtifact ? 'Review this revision before continuing.' : !active ? 'Viewing another stage.' : 'Start this execution step explicitly.';
  return <div className="ws-detail">
    <div className="ws-breadcrumb"><Link to="/">← Board</Link><strong>{snapshot?.metadata.ticketId ?? 'Loading…'}</strong><span title={snapshot?.metadata.title}>{snapshot?.metadata.title}</span>{snapshot && <JiraStatusBadge key={specId} specId={specId} version={version} />}{dev ? <div className="ws-dev-header-controls">
      <SelectDropdown label="Repository" value={repoId ?? null} onSelect={id => navigate('/specs/' + encodeURIComponent(specId) + '/dev/' + encodeURIComponent(id))} placeholder="Select a repository" options={repos.map(repo => ({ value: repo.repoId, label: repo.name }))} />
      <div className="ws-repository-mapping">{repoId ? repositoryMapping?.path ? <><span className="ws-muted">Working directory</span><button className={'ws-mapped-path' + (repositoryMapping.valid ? '' : ' ws-mapped-invalid')} aria-label="Change directory" title={repositoryMapping.path} disabled={busy} onClick={openMapping}><Icon name="folder" /><code className="ws-mono">{repositoryMapping.path}</code></button></> : <button className="ws-primary" disabled={busy} onClick={openMapping}><Icon name="folder" />Map local directory</button> : <span className="ws-muted">Select a repository to view its progress</span>}</div>
    </div> : <span className={'ws-center-tag ' + (snapshot?.remoteId === 'local' ? 'local' : '')}>{snapshot?.remoteId === 'local' ? 'local' : centers.find(center => center.remoteId === snapshot?.remoteId)?.name ?? snapshot?.remoteId}</span>}</div>
    {e2e && <div className="ws-e2e-heading"><h1>E2E Test</h1><Link className="ws-outline-button" to={'/specs/' + encodeURIComponent(specId)}>View Spec</Link></div>}
    {e2e && !view && snapshot && <div className="ws-notice"><p>{snapshot.shared.execution.status === 'completed' ? 'Loading test design workflow…' : 'Approve the Shared workflow before starting test design.'}</p></div>}
    <ExecutionProgress key={routeKey} target={target} execution={executionView?.execution} stageId={executionView?.currentStage.id} agentName={agentName}>{view?.execution.status === "running" && view.execution.runId && <button disabled={busy} onClick={() => void perform(() => service.pause(target!, { stageId: view.currentStage.id, expectedRevision: view.currentStage.revision, expectedPhase: view.phase, expectedRunId: view.execution.runId! }))}>Stop execution</button>}<WorkspaceExecutionDetails key={routeKey + ":" + stage?.id + ":" + modal} view={view} agentName={agentName} repositoryName={repos.find(repo => repo.repoId === repoId)?.name} onHistory={openHistory} /><button className="ws-reopen" disabled={!stage?.artifact || busy || (!e2e && publicationPending) || (e2e ? !!view?.missing || (!!view?.conflict && !view.conflict.startsWith('Shared-version dependency conflict')) || snapshot?.shared.execution.status !== 'completed' : executionBlocked) || view?.execution.status === 'running'} onClick={reopen}>Reopen stage</button></ExecutionProgress>
    {(flowError || (error && !publicationErrorShown)) && <div role="alert" className="ws-error">{flowError || error}</div>}
    {artifactReadError && <div role="alert" className="ws-error">{artifactReadError}<button onClick={() => void refresh(target ?? undefined)}>Retry loading</button></div>}
    {view?.conflict && <div className="ws-error">Draft conflict: {view.conflict}</div>}
    <ApprovalStatusBar pendingApprovals={view?.pendingApprovals ?? []} busy={approvalBusy} retryDisabled={busy || !!(dev && !view?.mapping?.valid) || !!view?.sharedStale} onRetry={eventId => void performApproval(() => service.retry(target!, eventId))} />
    <div className="ws-stage-card">
    <Card className="ws-timeline">{view ? <StageTimeline hideSkipped={documentOnly} spec={view.workflow} activeStageId={view.workflow.currentStageId} selectedStageId={stage!.id} onSelectStage={selectStage} /> : <nav aria-label="Workflow stages"><div className="ws-empty-stages">{(dev ? documentOnly ? ['design'] : ['design', 'develop', 'test', 'build', 'deploy', 'ops'] : e2e ? ['e2e_design'] : ['spec', 'requirements']).map((id, index) => <button disabled key={id} aria-label={'Select ' + STAGE_LABELS[id as StageId]}><span>{index + 1}</span>{STAGE_LABELS[id as StageId]}</button>)}</div></nav>}</Card>
    <div className="ws-stage-content" role="region" aria-label="Stage content" tabIndex={0}>
      {needsMapping ? <div className="ws-empty"><div className="ws-empty-icon"><Icon name="folder" size={28} /></div><h2>Map a local directory to begin</h2><p>Map an existing local checkout for {repos.find(repo => repo.repoId === repoId)?.name ?? 'this repository'} to open its development workflow.</p>{repositoryMapping?.path && repositoryMapping.error && <p className="ws-mapping-error">{repositoryMapping.error}</p>}<button className="ws-primary" disabled={busy} onClick={openMapping}><Icon name="folder" />Map local directory</button></div> : view && stage ? <>
        <div className="ws-stage-heading"><strong>{stageName}</strong><Badge tone={aiLabel === 'done' ? 'green' : 'blue'}>AI: {aiLabel}</Badge><Badge tone={gateTone}>{stage.id === 'develop' ? 'Plan: ' : 'Gate: '}{gateLabel}</Badge>{reportReview && <span className="ws-tag">Reports {reports.filter(item => item.review.status === 'approved').length}/{stage.subtasks?.length ?? reports.length}</span>}{(dev || e2e) && <span className="ws-center-tag">Shared context {view.sharedVersion?.slice(0, 8) ?? 'Unbound'}</span>}<span className="ws-grow" />{showVersionSwitch && <ArchivedVersionSwitch value={selectedVersion} onChange={value => setReadingVersion({ key: readingKey, value })} />}{target && <WorkspaceIdeHandoff key={routeKey + ":" + stage.id + ":" + modal + ":" + settings?.language} target={target} version={version} disabled={busy || executionBlocked || view.execution.status === 'running'} />}<span className="ws-muted">Revision {stage.revision}</span>{reportReview && <span className="ws-tag">implementation reports</span>}</div>
        {reportReview && !availableReports.length ? <div className="ws-empty"><h2>Loading implementation reports…</h2></div> : reportReview && availableReports.length ? <div className="ws-reports">
          <aside><h3>Implementation reports <span>{availableReports.filter(item => item.review.status === 'approved').length}/{availableReports.length}</span></h3>{availableReports.map((item, index) => <button key={item.subtaskId} aria-pressed={item.subtaskId === selectedReport} onClick={() => setSelectedReport(item.subtaskId)}><span className="ws-task-number">{item.review.status === 'approved' ? '✓' : index + 1}</span><div><strong>{readTranslated && !reportsPending ? item.localized?.description ?? item.description : item.description}</strong><small>{item.review.status.replaceAll('_', ' ')}{item.sourceChanged && ' · source changed'}</small></div></button>)}<button className="ws-plan-link" onClick={() => setSelectedReport('')}>View development plan</button></aside>
          <div className="ws-report">{displayedReport ? <>
            <div className="ws-report-heading"><span className="ws-eyebrow">{displayedReport.subtaskId} · Implementation report</span><Badge tone={displayedReport.review.status === 'approved' ? 'green' : 'amber'}>{displayedReport.review.status.replaceAll('_', ' ')}</Badge></div>
            {reportLoading ? <div className="ws-empty" role="status"><h2>Loading archived content…</h2></div> : reportTranslationFailed ? <TranslationStatus versioned source="archived" translation={report?.translation} original="" onRetry={() => void refresh(target!)} /> : <>
              <h2>{reportLocalized?.description ?? displayedReport.description}</h2>
              <TranslationStatus versioned source={displayedReport.source} translation={readTranslated ? report?.translation : undefined} original={displayedReport.content} onRetry={() => void refresh(target!)} />
              {(reportLocalized?.review ?? displayedReport.review).comment && <p>{(reportLocalized?.review ?? displayedReport.review).comment}</p>}
              <WorkspaceReport content={reportLocalized?.content ?? displayedReport.content} renderSummary={renderReviewMarkdown} />
              <details><summary>Task requirements</summary><Markdown>{reportLocalized?.prompt ?? stage.subtasks?.find(task => task.id === displayedReport.subtaskId)?.prompt ?? reportLocalized?.description ?? displayedReport.description}</Markdown></details>
              <details><summary>Review history</summary><pre>{JSON.stringify(reportLocalized?.reviewHistory ?? stage.subtasks?.find(task => task.id === displayedReport.subtaskId)?.reviewHistory ?? [], null, 2)}</pre></details>{reportActions}
            </>}
          </> : artifactLoading ? <div className="ws-empty" role="status"><h2>Loading archived content…</h2></div> : artifactTranslationFailed ? <TranslationStatus versioned source="archived" translation={artifact?.translation} original="" onRetry={() => void refresh(target!)} /> : artifactText && renderReviewMarkdown(artifactText)}</div>
        </div> : <div className="ws-document">
          {(dev || e2e) && view.sharedStale && <div className="ws-notice amber"><Icon name="info" /><div><strong>Shared context has changed</strong><p>{e2e ? 'Reopen test design against the approved shared specification before continuing.' : 'Reopen DESIGN against the approved shared specification before continuing.'}</p></div><button disabled={busy || (!e2e && publicationPending) || (dev && !view.mapping?.valid) || snapshot?.shared.execution.status !== 'completed'} onClick={() => { selectStage(e2e ? 'e2e_design' : 'design'); setComment(''); setModal('reopen'); }}>Update context</button></div>}
          {stage.skipped ? <div className="ws-empty"><h2>{stageName} is skipped</h2><p>{stage.skipReason}</p></div> : !artifactLoading && !artifactReadError && displayedArtifact ? <><h1 className="ws-document-title">{snapshot?.metadata.ticketId} — {docTitle}</h1><p className="ws-artifact-location">Artifact: <code>artifacts/{stage.id}.md</code></p>
            <TranslationStatus versioned source={displayedArtifact.source} translation={readTranslated ? artifact?.translation : undefined} original={displayedArtifact.content} onRetry={() => void refresh(target!)} />
            {!artifactTranslationFailed && <>{renderReviewMarkdown(artifactText ?? '')}
              {stage.id === 'develop' && <section><h3>Implementation tasks</h3><div className="ws-criteria">{(readTranslated ? artifact?.localized?.subtasks ?? artifact?.subtasks : displayedArtifact.subtasks)?.map((task, index) => <div className="ws-criterion" key={task.id}><strong>{index + 1}</strong><div><b>{task.id} · {task.description}</b><p>{task.status} · {task.requirementRef}</p></div></div>)}</div></section>}
            </>}
          </> : stage.artifact ? <div className="ws-empty" role={artifactReadError ? undefined : 'status'} aria-live="polite">
            <div className="ws-empty-icon"><Icon name="sync" size={26} /></div><span className="ws-eyebrow">{stageName}</span>
            <h2>{artifactReadError ? stage.gate.status === 'approved' ? 'Unable to load archived content' : 'Unable to load stage document' : stage.gate.status === 'approved' ? 'Loading archived content…' : 'Loading stage document…'}</h2>
            <p>{artifactReadError ? 'Use Retry loading above to read this document again.' : stage.gate.status === 'approved' && readTranslated ? 'Loading the archive and preparing its Chinese reading version. This stage is already approved.' : 'Loading the existing document. This does not start the Agent or change its approval.'}</p>
          </div> : <div className="ws-empty"><div className="ws-empty-icon"><Icon name="play" size={26} /></div><span className="ws-eyebrow">{stageName}</span><h2>{active && view.execution.status === 'running' ? 'Preparing ' + stageName : active ? 'Ready when you are' : stageName + ' has not started'}</h2><p>{active && view.execution.status === 'running' ? agentName + ' is working only on this execution step.' : active ? view.phase === 'implementation' ? 'The development plan is approved. Start implementation explicitly; no task has run yet.' : 'The previous review is complete. Select your Agent and click Start to work on this stage.' : 'Complete the earlier review gates to unlock this stage.'}</p><span className="ws-center-tag">Agent {view.execution.status === 'running' ? 'running' : 'not started'}</span></div>}
        </div>}
      </> : <div className="ws-empty"><div className="ws-empty-icon"><Icon name="code" size={28} /></div><h2>{!target ? 'Choose a repository to begin' : 'Loading workflow…'}</h2><p>{!target ? documentOnly ? 'Select a repository to prepare and review its DESIGN. This workflow ends after design approval.' : 'Select a repository to open its independent development workflow. DESIGN, DEVELOP, TEST, BUILD, DEPLOY and OPS have independent progress for every repository.' : error || 'Preparing this workflow.'}</p>{!target && <span className="ws-center-tag">Shared context {snapshot?.shared.sharedVersion?.slice(0, 8) ?? 'Not approved'}</span>}</div>}
    </div>
    </div>
    {modal === 'revise' && <Card className="ws-foot ws-foot-revising">
      <form className="ws-revision-form" onSubmit={e => {
        e.preventDefault(); if (!canSubmitReview || !revisionComment) return;
        if (reportReview) void reviewReport('needs_revision', revisionComment);
        else void perform(() => service.action(target!, 'revise', { ...decision(), comment: revisionComment, reviewComments: buildReviewComments(inlineComments, comment) }));
      }}>
        <p>Select a paragraph in the document to add a revision comment.</p>{reviewKey !== annotationKey && <p role="alert">Content changed or is reloading. Close this panel and review the current content before submitting.</p>}
        {annotations.length > 0 && <div className="ws-revision-notes">{annotations.map(annotation => <div className="ws-revision-note" key={annotation.id}>
          <div><blockquote>{annotation.selectedText}</blockquote><p>{annotation.comment}</p></div>
          <button type="button" aria-label="Remove annotation" disabled={busy} onClick={() => removeAnnotation(annotation.id)}>×</button>
        </div>)}</div>}
        {error && <p role="alert">{error}</p>}<div className="ws-revision-controls">
          <input aria-label="Overall revision comment" placeholder="Overall revision comment (optional)…" value={comment} disabled={busy} onChange={e => setComment(e.target.value)} />
          <button className="ws-primary" disabled={!canSubmitReview || !revisionComment}>Request revision</button>
          <button type="button" disabled={busy} onClick={() => { setComment(''); setModal(null); }}>Cancel</button>
        </div>
      </form>
    </Card>}
    {modal !== 'revise' && <Card className="ws-foot"><div className="ws-footer-status">{stage && <Badge tone={gateTone}>{stage.id === 'develop' ? 'Plan: ' : 'Gate: '}{gateLabel}</Badge>}<p>{target ? footerDescription : 'Choose a repository, then map its local directory before starting.'}</p></div><div>
      {pendingArtifact && !reportReview ? <><button className="ws-danger" disabled={busy || executionBlocked} onClick={() => openReview('reject')}>Reject</button><button className="ws-revise-button" disabled={busy || executionBlocked} onClick={() => openReview('revise')}>Revise{annotations.length > 0 && <span className="ws-revision-count" aria-hidden="true">{annotations.length}</span>}</button><button className="ws-primary" disabled={busy || executionBlocked} onClick={() => void performApproval(() => service.action(target!, 'approve', decision()), true)}>{busy ? 'Approving…' : 'Approve'}</button></> : reportReview ? <><button disabled={busy || executionBlocked} onClick={() => { setComment(''); setModal('bulk'); }}>Review all reports</button><button className="ws-primary" disabled={busy || executionBlocked || !reports.some(item => item.review.status === 'pending_review') || reports.some(item => item.sourceChanged)} onClick={() => void performApproval(() => service.reviewAll(target!, { jiraBindingVersion: view?.jiraComments?.binding?.version, expectedRevision: stage!.revision, verdict: 'approved', profileId: profile || undefined, reviews: reports.filter(item => item.review.status === 'pending_review').map(item => ({ subtaskId: item.subtaskId, expectedReviewId: item.review.id, codeFingerprint: item.review.codeFingerprint, expectedDigest: item.digest })) }), true)}>Approve all pending</button></> : active && stage && !stage.skipped && view?.execution.status !== 'completed' ? <><span className="ws-muted">Agent</span><AgentSelect value={profile} onSelect={setProfile} disabled={busy || view?.execution.status === 'running'} /><button className="ws-primary" disabled={busy || !view || !canStart(view)} onClick={() => void perform(start)}>{busy ? 'Starting…' : view?.phase === 'implementation' ? 'Start implementation' : view?.execution.status === 'running' ? 'Agent running…' : 'Start'}</button></> : null}
      {target && view && !e2e && <DeliveryAcceptanceAction key={'acceptance:' + routeKey} specId={specId} version={version} active={view.execution.status === 'completed' && !documentOnly && view.remoteId !== 'local'} disabled={busy || executionBlocked} onChange={() => refresh(target)} />}
      {!dev && !e2e && view?.execution.status === 'completed' && <Link className="ws-primary" to={'/specs/' + encodeURIComponent(specId) + '/dev'}>{documentOnly ? 'Open Design' : 'Open Dev'}</Link>}
    </div>{view && !view.runnerAvailable && active && <p>Configure an available local Agent to enable Start.</p>}</Card>}
    {modal === 'map' && <Dialog className="ws-workspace-dialog" title="Map local development directory" onClose={() => setModal(null)} busy={busy || pickingDirectory}>
      <form onSubmit={e => { e.preventDefault(); if (busy || pickingDirectory) return; void perform(async () => { await service.map(repoId!, directory); if (view) return service.flow(target!); }); }}>
        <div className="dialog-body ws-form">
          <div className="ws-notice"><Icon name="folder" /><p>This mapping is used for <strong>{documentOnly ? 'DESIGN' : 'every Dev stage'}</strong>{documentOnly ? '' : ', from DESIGN through OPS'}. It belongs only to this machine.</p></div>
          <label>Repository<input readOnly value={repos.find(repo => repo.repoId === repoId)?.name ?? repoId} /></label>
          <div className="ws-directory-field"><span className="ws-directory-label">Local directory</span><div className="ws-directory-picker">
            <button type="button" data-autofocus aria-label="Browse for local directory" disabled={busy || pickingDirectory} onClick={() => void browseDirectory()}><Icon name="folder" />{pickingDirectory ? 'Opening…' : 'Browse…'}</button>
          </div><p className="ws-directory-path" role="status" aria-label="Local directory">{directory || 'No directory selected'}</p></div>
          <p>Use an existing checkout or your own worktree. Its branch and edits will be preserved.</p>{error && <p role="alert">{error}</p>}
        </div>
        <div className="dialog-footer"><button type="button" onClick={() => setModal(null)} disabled={busy || pickingDirectory}>Cancel</button><button className="ws-primary" disabled={busy || pickingDirectory || !directory.trim()}>Save mapping</button></div>
      </form>
    </Dialog>}
    {['reject', 'reopen'].includes(modal ?? '') && <Dialog className="ws-workspace-dialog" title={modal === 'reopen' ? 'Reopen ' + stageName : 'Reject' + (reportReview ? ' implementation' : ' stage')} onClose={() => setModal(null)} busy={busy}><form onSubmit={e => { e.preventDefault(); if ((modal !== 'reopen' && !canSubmitReview) || (modal === 'reopen' && publicationPending && !e2e)) return; if (reportReview && modal !== 'reopen') void reviewReport('rejected'); else void perform(() => service.action(target!, modal!, decision()), modal === 'reopen'); }}><div className="dialog-body ws-form"><p className="ws-muted">{modal === 'reopen' ? e2e ? 'Reopen test design against the current approved Shared version. Any pending approval is archived and replaced; the new revision waits for Start.' : 'Reopen this stage and invalidate affected downstream work. It will wait for Start before generating a new revision.' : 'Describe what needs to change. Feedback stays local and starts rework of the current execution step.'}</p><label>{modal === 'reopen' ? 'Reason' : 'Review comment'}<textarea placeholder={modal === 'reopen' ? 'Explain what needs to change…' : 'Describe the changes needed…'} data-autofocus required rows={5} value={comment} onChange={e => setComment(e.target.value)} /></label><p>{modal === 'reopen' ? 'Affected downstream work becomes outdated and waits for Start.' : 'Rework starts only this stage or implementation step.'}</p>{error && <p role="alert">{error}</p>}</div><div className="dialog-footer"><button type="button" onClick={() => setModal(null)} disabled={busy}>Cancel</button><button className="ws-primary" disabled={busy || (publicationPending && (modal !== 'reopen' || !e2e)) || !comment.trim() || (modal !== 'reopen' && !canSubmitReview)}>{modal === 'reopen' ? 'Reopen stage' : 'Reject' + ' & rework'}</button></div></form></Dialog>}
    {modal === 'bulk' && <Dialog className="ws-workspace-dialog" title="Review all reports" onClose={() => setModal(null)} busy={busy}><div className="dialog-body ws-form">{reports.filter(item => item.review.status === 'pending_review').map(item => <Card key={item.subtaskId}><h3>{item.description}</h3><ImplementationReportContent content={item.content} /></Card>)}<label>Review comment<textarea value={comment} onChange={e => setComment(e.target.value)} /></label>{error && <p role="alert">{error}</p>}</div><div className="dialog-footer">{(['approved', 'needs_revision', 'rejected'] as const).map(verdict => <button key={verdict} disabled={busy || executionBlocked || !reports.some(item => item.review.status === 'pending_review') || reports.some(item => item.sourceChanged) || (verdict !== 'approved' && !comment.trim())} onClick={() => void (verdict === 'approved' ? performApproval : perform)(() => service.reviewAll(target!, { jiraBindingVersion: view?.jiraComments?.binding?.version, expectedRevision: stage!.revision, verdict, comment, profileId: profile || undefined, reviews: reports.filter(item => item.review.status === 'pending_review').map(item => ({ subtaskId: item.subtaskId, expectedReviewId: item.review.id, codeFingerprint: item.review.codeFingerprint, expectedDigest: item.digest })) }), true)}>{verdict === 'approved' ? 'Approve all pending' : verdict === 'rejected' ? 'Reject all pending' : 'Revise all pending'}</button>)}</div></Dialog>}
    {modal === 'history' && target && <Dialog className="ws-workspace-dialog" title="Approval history" onClose={() => setModal(null)}><div className="dialog-body ws-form"><ApprovalHistory target={target} /></div><div className="dialog-footer"><button onClick={() => setModal(null)}>Close</button></div></Dialog>}
  </div>;
}
