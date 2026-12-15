import { EditIcon, TrashIcon } from './icons';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { AGENT_LABELS, type AgentDetection, type AgentProfile, type AgentSettings } from '../types';
import { changeAgent, configurationLabel, useConfiguredModel, useCustomModel, useLocalModel } from '../lib/agent-profiles';
import { Dialog } from './Dialog';
import { SelectDropdown } from './SelectDropdown';
import { useAgentModels } from '../lib/use-agent-models';

const advancedFields = [
  ['provider', 'Provider', 'Use local provider'],
  ['baseUrl', 'Base URL', 'Use local endpoint'],
  ['credentialEnv', 'Credential environment variable', 'HYPERSPACE_API_KEY'],
  ['command', 'Command', 'Automatically find an installation'],
  ['configPath', 'Config path', 'Use local default'],
] as const;
const modelExamples = { codex: 'e.g. gpt-6.1-sol', claude: 'e.g. sonnet', opencode: 'e.g. provider/model-id' };

export function AgentSettingsDialog({ onClose, onSaved }: { onClose: () => void; onSaved?: (settings: AgentSettings) => void }) {
  const [settings, setSettings] = useState<AgentSettings | null>(null);
  const [editor, setEditor] = useState<{ mode: 'add' | 'edit'; profile: AgentProfile } | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [checks, setChecks] = useState<Awaited<ReturnType<typeof api.testAgent>>['checks']>([]);
  const [refresh, setRefresh] = useState(0);
  const [discovery, setDiscovery] = useState<{ key: string; result?: AgentDetection; error?: string } | null>(null);
  const [query, setQuery] = useState('');
  const [customModel, setCustomModel] = useState(false);
  const displayModel = useAgentModels(settings?.profiles ?? [], refresh);

  useEffect(() => {
    let alive = true;
    api.agentSettings().then((value) => {
      if (alive) { setSettings(value); }
    }).catch((e) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, []);

  const profile = editor?.profile;
  const profileId = profile?.id;
  const lookupKey = JSON.stringify([profileId, profile?.agent, profile?.command || undefined, profile?.configPath || undefined, refresh]);
  const currentDiscovery = discovery?.key === lookupKey ? discovery : null;
  const detected = currentDiscovery?.result;
  const detecting = !!profile && !currentDiscovery;

  useEffect(() => {
    if (!profile) return;
    let alive = true;
    const timer = setTimeout(() => {
      api.detectAgent({ agent: profile.agent, command: profile.command || undefined, configPath: profile.configPath || undefined })
        .then((result) => {
          if (!alive) return;
          setDiscovery({ key: lookupKey, ...(result.error || !result.available
            ? { error: result.error || 'No working installation found. Set Command in Advanced settings.' }
            : { result }) });
        }).catch((e) => { if (alive) setDiscovery({ key: lookupKey, error: e.message }); });
    }, 250);
    return () => { alive = false; clearTimeout(timer); };
  }, [lookupKey]);

  function replaceProfile(value: AgentProfile) {
    setMessage(''); setChecks([]); setError(null);
    setEditor((current) => current && ({ ...current, profile: value }));
  }
  function patchProfile(patch: Partial<AgentProfile>) { if (profile) replaceProfile({ ...profile, ...patch }); }
  function resetFeedback() { setMessage(''); setChecks([]); setError(null); setQuery(''); setCustomModel(false); setDiscovery(null); }
  function editProfile(value: AgentProfile) { resetFeedback(); setEditor({ mode: 'edit', profile: { ...value } }); }
  function returnToList() { setEditor(null); resetFeedback(); }
  function acceptProfile() {
    if (!editor || !formRef.current?.reportValidity()) return;
    const value = resolvedProfile(editor.profile);
    setSettings((current) => current && ({ ...current, profiles: editor.mode === 'add'
      ? [...current.profiles, value] : current.profiles.map((item) => item.id === value.id ? value : item) }));
    returnToList();
  }
  function deleteProfile(id: string) {
    resetFeedback();
    setSettings((current) => current && ({ ...current,
      profiles: current.profiles.filter((item) => item.id !== id),
      defaultProfileId: current.defaultProfileId === id ? undefined : current.defaultProfileId }));
  }
  async function run(action: () => Promise<void>) {
    setBusy(true); setError(null); setMessage('');
    try { await action(); } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  function addProfile() {
    if (!settings) return;
    const added: AgentProfile = { id: 'profile-' + crypto.randomUUID(), name: 'Codex', agent: 'codex', version: 1 };
    resetFeedback(); setEditor({ mode: 'add', profile: added });
  }
  function resolvedProfile(value: AgentProfile): AgentProfile {
    return { ...value, name: value.name.trim() || AGENT_LABELS[value.agent],
      ...(!value.command && value.id === profileId && detected?.command ? { command: detected.command } : {}) };
  }
  const models = detected?.models ?? [];
  const selectedModel = profile?.model ? models.findIndex((model) => model.id === profile.model && (!profile.provider || model.provider === profile.provider)) : -1;
  const modelValue = customModel || (profile?.model && selectedModel < 0) ? 'custom' : selectedModel >= 0 ? 'configured:' + selectedModel : '';
  const visibleModels = models.map((model, index) => ({ ...model, index })).filter((model) => model.index === selectedModel ||
    (model.label + ' ' + model.id + ' ' + (model.provider ?? '')).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));

  return <Dialog className="ws-agent-dialog" title={editor?.mode === 'add' ? 'Add configuration' : editor ? 'Edit configuration' : 'Agent settings'} onClose={onClose} onBack={editor?.mode === 'edit' ? acceptProfile : undefined} busy={busy}>
    <form ref={formRef} onSubmit={(e) => {
      e.preventDefault();
      if (editor?.mode === 'add') { acceptProfile(); return; }
      if (!editor && settings) void run(async () => {
        const saved = await api.saveAgentSettings({ ...settings, profiles: settings.profiles.map(resolvedProfile) });
        onSaved?.(saved);
        onClose();
      });
    }}>
      <div className="dialog-body">
        <fieldset disabled={busy} className="p-6 flex flex-col gap-4">
          <p className="text-sm text-slate-600">Choose an Agent to use your local connection and model. Give configurations a custom name only when you need to distinguish them.</p>
          {!settings && !error && <p role="status">Loading settings…</p>}
          {settings && <>
            {!editor && <>
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-sm font-semibold">Configurations</h3>
                <button type="button" onClick={addProfile} className="rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-700">Add configuration</button>
              </div>
              {settings.profiles.length === 0 && <p className="text-sm text-slate-500">No configurations yet. Add a configuration to get started.</p>}
              <ul aria-label="Agent configurations" className="flex flex-col gap-2">
                {settings.profiles.map((item) => <li key={item.id} className="glass rounded-2xl flex items-center gap-3 px-4 py-3 transition hover:bg-blue-50">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="font-semibold text-sm truncate">{item.name || AGENT_LABELS[item.agent]}</p>
                      {settings.defaultProfileId === item.id && <span className="shrink-0 text-[11px] rounded-full px-2 py-0.5 bg-blue-50 text-blue-700 font-medium">Default</span>}
                    </div>
                    <p className="text-xs text-slate-500 truncate mt-1">{AGENT_LABELS[item.agent]} · {displayModel(item)}{item.provider ? ' · ' + item.provider : ''}</p>
                    {item.baseUrl && <p className="text-xs text-slate-500 truncate mt-1" title={item.baseUrl}>{item.baseUrl}</p>}
                  </div>
                  <button type="button" aria-label={'Edit ' + item.name} title="Edit configuration" onClick={() => editProfile(item)} className="rounded-lg p-2 text-blue-700 hover:bg-blue-100"><EditIcon /></button>
                  <button type="button" aria-label={'Delete ' + item.name} title="Delete configuration" onClick={() => deleteProfile(item.id)} className="rounded-lg p-2 text-slate-500 hover:bg-red-50 hover:text-red-600"><TrashIcon size={18} /></button>
                </li>)}
              </ul>
              <div className="border-t border-blue-100 pt-4">
                <div className="field">User default<SelectDropdown label="User default" className="w-full" value={settings.defaultProfileId ?? ''} onSelect={(value) => setSettings({ ...settings, defaultProfileId: value || undefined })} options={[{ value: '', label: 'No default' }, ...settings.profiles.map((item) => ({ value: item.id, label: configurationLabel({ ...item, model: displayModel(item) }) }))]} /></div>
              </div>
              <div className="field">Agent language<SelectDropdown label="Agent language" className="w-full" value={settings.language ?? 'en'} onSelect={(value) => setSettings({ ...settings, language: value as AgentSettings['language'] })} options={[
                { value: 'en', label: 'English' },
                { value: 'zh-CN', label: 'Chinese' },
              ]} /><small className="text-slate-500">Archived documents follow this language. Existing drafts stay unchanged; running tasks use the new language on the next Start.</small></div>
            </>}
            {profile && <>
              <div className="field">Agent<SelectDropdown label="Agent" className="w-full" value={profile.agent} onSelect={(value) => {
                replaceProfile(changeAgent(profile, value as AgentProfile['agent'])); setCustomModel(false); setQuery('');
              }} options={Object.entries(AGENT_LABELS).map(([value, label]) => ({ value, label }))} /></div>
              <div className="rounded-xl border border-blue-100 bg-blue-50 p-3 text-sm space-y-2">
                {detecting && <p role="status">Reading local configuration…</p>}
                {currentDiscovery?.error && <p role="alert" className="text-red-600">{currentDiscovery.error}</p>}
                {detected && <>
                  <p role="status">Local configuration detected{detected.version ? ' · ' + detected.version : ''}</p>
                  <p className="text-xs text-slate-600">Using {detected.installations?.find((item) => item.command === detected.command)?.label || AGENT_LABELS[profile.agent]}</p>
                  <p>Current: {detected.model || 'Agent default'}</p>
                  {detected.baseUrl && <p className="text-xs text-slate-600 break-all">Connection: {detected.baseUrl}</p>}
                </>}
                <button type="button" disabled={detecting} onClick={() => { setRefresh((value) => value + 1); setChecks([]); setMessage(''); }} className="text-blue-700 disabled:opacity-50">Refresh local config</button>
              </div>
              {models.length > 1 && <label className="field">Search models<input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search configured models" /></label>}
              <div className="field">Model<SelectDropdown label="Model" className="w-full" value={modelValue} disabled={detecting} onSelect={(value) => {
                setCustomModel(value === 'custom');
                if (!value) replaceProfile(useLocalModel(profile));
                else if (value !== 'custom') replaceProfile(useConfiguredModel(profile, models[Number(value.split(':')[1])]));
              }} options={[
                { value: '', label: 'Use local current model' },
                ...visibleModels.map((model) => ({ value: 'configured:' + model.index, label: model.label + (model.provider ? ' · ' + model.provider : '') })),
                { value: 'custom', label: 'Custom model…' },
              ]} /></div>
              {modelValue === 'custom' && <label className="field">Custom model ID<input aria-label="Custom model ID" value={profile.model ?? ''} placeholder={modelExamples[profile.agent]} onChange={(e) => replaceProfile(useCustomModel(profile, e.target.value))} /><span className="text-xs text-slate-500">{profile.agent === 'opencode' ? 'Use the provider/model-id from your OpenCode configuration.' : 'Use a model ID or alias supported by your configured connection.'}</span></label>}
              <p className="text-xs text-slate-500">{detecting ? 'Reading available model choices…' : models.length ? 'Choices come from local configuration; Test connection confirms access.' : 'No model list is available. Use the local current model or enter a custom model.'}</p>
              <details className="rounded-xl border border-blue-100 p-3">
                <summary className="cursor-pointer text-sm font-medium text-blue-700">Advanced settings</summary>
                <div className="mt-4 grid sm:grid-cols-2 gap-4">
                  {!!detected?.installations?.length && <div className="field sm:col-span-2">Installation<SelectDropdown label="Installation" className="w-full" value={profile.command || detected.command || ''} onSelect={(value) => patchProfile({ command: value || undefined })} options={[
                    ...(profile.command && !detected.installations.some((item) => item.command === profile.command) ? [{ value: profile.command, label: profile.command }] : []),
                    ...detected.installations.map((item) => ({ value: item.command, label: item.label + ' · ' + item.command })),
                  ]} /></div>}

                  <label className="field sm:col-span-2">Configuration name<input aria-label="Configuration name" value={profile.name} placeholder={AGENT_LABELS[profile.agent]} onChange={(e) => patchProfile({ name: e.target.value })} /><span className="text-xs text-slate-500">Optional. Defaults to the Agent name.</span></label>
                  {advancedFields.map(([key, label, placeholder]) => <label key={key} className="field">{label}<input value={profile[key] ?? ''} placeholder={key === 'command' && detected?.command ? detected.command : placeholder} pattern={key === 'credentialEnv' ? '[A-Za-z_][A-Za-z0-9_]*' : undefined} title={key === 'credentialEnv' ? 'Environment variable name only, such as HYPERSPACE_API_KEY' : undefined} autoComplete="off" onChange={(e) => patchProfile({ [key]: e.target.value || undefined })} /></label>)}
                  <p className="text-xs text-slate-500 sm:col-span-2">Leave overrides empty to use local settings. Credential environment variable stores a variable name only; set its value where Dashboard runs.</p>
                </div>
              </details>
              <div><button type="button" disabled={detecting} onClick={() => run(async () => {
                const result = await api.testAgent(resolvedProfile(profile)); setChecks(result.checks);
                setMessage(result.ok ? 'Connection checks passed.' : 'Connection checks failed. Review the results below.');
              })} className="rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-700 disabled:opacity-50">Test connection</button></div>
            </>}
          </>}
          {checks.length > 0 && <ul className="text-sm space-y-2">{checks.map((check, index) => <li key={index} className={check.status === 'failed' ? 'text-red-600' : 'text-slate-600'}><strong>{check.name}: {check.status}</strong> — {check.message}</li>)}</ul>}
          {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
          {busy && <p role="status" className="text-sm text-slate-600">Working…</p>}
          {message && <p role="status" className="text-sm text-blue-700">{message}</p>}
        </fieldset>
      </div>
      <div className="dialog-footer bg-white border-t border-blue-100 flex flex-wrap justify-end gap-3 px-6 py-4">
        {editor?.mode === 'edit' ? <button type="button" onClick={acceptProfile} disabled={busy} className="rounded-lg px-4 py-2 text-sm hover:bg-blue-50">Back to overview</button> : <>
        <button type="button" onClick={editor ? returnToList : onClose} disabled={busy} className="rounded-lg px-4 py-2 text-sm hover:bg-blue-50">{editor ? 'Cancel' : 'Close'}</button>
        <button type="submit" disabled={busy || !settings || (editor?.mode === 'add' && detecting)} className="joule-gradient rounded-lg px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{editor ? 'Add' : 'Save settings'}</button>
        </>}
      </div>

    </form>
  </Dialog>;
}
