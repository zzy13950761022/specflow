import { boardStatus } from '../lib/board';
import { isFinalStage } from '../../../src/core/workflow-policy';
import { configurationLabel } from '../lib/agent-profiles';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { SelectDropdown } from './SelectDropdown';
import { ExecutionDetails } from './ExecutionDetails';
import { AGENT_LABELS, type AgentSettings, type SpecFile, type Stage } from '../types';

export function WorkflowControls({ repoId, spec, stage, onDone, profileId, onProfileChange }: { repoId: string; spec: SpecFile; stage: Stage; onDone: () => void; profileId: string; onProfileChange: (id: string) => void }) {
  const [reason, setReason] = useState('');
  const [reworking, setReworking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [runnerAvailable, setRunnerAvailable] = useState(false);
  const [settings, setSettings] = useState<AgentSettings | null>(null);
  useEffect(() => { let alive = true; api.agentSettings().then((value) => { if (alive) { setSettings(value); onProfileChange(spec.automation?.profile ? '' : value.defaultProfileId ?? ''); } }).catch((e) => { if (alive) setError(e.message); }); return () => { alive = false; }; }, [repoId, spec.ticketId, spec.automation?.profile?.id, spec.automation?.profile?.version, onProfileChange]);
  useEffect(() => { let alive = true; api.automationAvailable().then((value) => { if (alive) setRunnerAvailable(value.available); }).catch(() => {}); return () => { alive = false; }; }, []);
  useEffect(() => {
    let alive = true;
    api.execution(repoId, spec.ticketId).then((execution) => { if (alive) setNext(execution.error ?? execution.actions[0]?.reason ?? null); }).catch(() => {});
    return () => { alive = false; };
  }, [repoId, spec.ticketId, spec.updatedAt, stage.revision]);
  async function run(action: () => Promise<unknown>) {
    setBusy(true); setError(null);
    try { await action(); setReworking(false); setReason(''); onDone(); }
    catch (error) { setError(String((error as Error).message)); }
    finally { setBusy(false); }
  }
  const paused = spec.execution.status === 'paused';
  const status = boardStatus(spec);
  const active = spec.currentStageId === stage.id;
  const canAdvance = active && !spec.automation?.enabled && stage.gate.status === 'approved' && !isFinalStage(spec, stage.id) && (stage.id !== 'develop' || (stage.subtasks?.length && stage.subtasks.every((task) => task.completed && task.review?.status === 'approved')));
  return (
    <div className="glass rounded-xl px-3 py-2 flex flex-col gap-2 shrink-0 max-h-[35vh] overflow-y-auto">
      <div className="flex flex-wrap gap-2 items-center text-xs">
        <span className="inline-flex items-center gap-2 font-medium text-slate-700 mr-auto">
          <span>{spec.automation?.profile ? AGENT_LABELS[spec.automation.profile.agent] + ' · ' : ''}{status.replaceAll('_', ' ')}{spec.automation?.mode === 'ide' ? ' · IDE' : ''}</span>
          {status === 'running' && <span aria-hidden="true" className="size-3 shrink-0 animate-spin motion-reduce:animate-none rounded-full border-2 border-blue-200 border-t-blue-600" />}
        </span>
        <ExecutionDetails spec={spec} next={next} />
        {(runnerAvailable || !!settings?.profiles.length) && !spec.automation?.enabled && spec.execution.status !== 'completed' && spec.automation?.mode !== 'ide' && <button disabled={busy} className="rounded-lg px-3 py-1 bg-blue-100 disabled:opacity-50" onClick={() => run(() => api.configureAutomation(repoId, spec.ticketId, true, profileId || undefined))}>Run in Dashboard</button>}
        {spec.automation?.mode === 'ide' && spec.execution.status !== 'completed' && <button disabled={busy} className="joule-gradient text-white rounded-lg px-3 py-1.5 text-xs disabled:opacity-50" onClick={() => run(() => api.resumeAutomation(repoId, spec.ticketId, profileId || undefined))}>Resume in Dashboard</button>}
        {spec.automation?.status === 'failed' && <button disabled={busy} className="rounded-lg px-3 py-1 bg-orange-100 disabled:opacity-50" onClick={() => run(() => api.retryAutomation(repoId, spec.ticketId))}>Retry agent execution</button>}
        {!spec.automation?.enabled && !!settings?.profiles.length && <div className="text-xs flex flex-wrap items-center gap-2">Execution configuration<SelectDropdown label="Execution configuration" className="max-w-[18rem]" value={profileId} onSelect={onProfileChange} options={[{ value: '', label: spec.automation?.profile ? 'Keep current configuration · ' + spec.automation.profile.name + ' v' + spec.automation.profile.version : 'Use default configuration' }, ...settings.profiles.map((profile) => ({ value: profile.id, label: configurationLabel(profile) }))]} /></div>}
        {(paused || (spec.automation?.enabled && spec.automation.status === 'running')) && spec.execution.status !== 'completed' && (
          <button disabled={busy} className="rounded-lg px-3 py-1 bg-blue-100 disabled:opacity-50" onClick={() => run(() => paused ? api.resume(repoId, spec.ticketId) : api.pause(repoId, spec.ticketId))}>
            {paused ? 'Resume execution' : 'Pause execution'}
          </button>
        )}
        {stage.artifact && !stage.skipped && !paused && spec.automation?.status !== 'running' && (
          <button disabled={busy} className="rounded-lg px-3 py-1 bg-orange-100 disabled:opacity-50" onClick={() => setReworking(!reworking)}>Reopen stage</button>
        )}
        {canAdvance && !paused && <button disabled={busy} className="rounded-lg px-3 py-1 bg-blue-100 disabled:opacity-50" onClick={() => run(() => api.advance(repoId, spec.ticketId, stage.id))}>Advance stage</button>}
        {active && !paused && !spec.automation?.enabled && (stage.id === 'test' || stage.id === 'build') && stage.gate.status !== 'approved' && (
          <button disabled={busy || !!stage.activeCheck} className="rounded-lg px-3 py-1 bg-blue-100 disabled:opacity-50" onClick={() => run(() => api.runCheck(repoId, spec.ticketId, stage.id as 'test' | 'build'))}>
            {stage.activeCheck ? 'Check running…' : 'Run ' + stage.id + ' check'}
          </button>
        )}
      </div>
      {spec.automation?.error && <p role="alert" className="text-sm text-red-600">{spec.automation.error}</p>}
      {reworking && (
        <div className="flex gap-2">
          <input aria-label="Rework reason" placeholder="Why does this stage need rework?" value={reason} onChange={(event) => setReason(event.target.value)} className="flex-1 border border-blue-200 rounded-lg p-2 text-sm" />
          <button disabled={busy || !reason.trim()} onClick={() => run(() => api.reopen(repoId, spec.ticketId, stage.id, reason.trim()))} className="rounded-lg bg-orange-100 px-3 text-sm disabled:opacity-50">Confirm rework</button>
        </div>
      )}
      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
    </div>
  );
}
