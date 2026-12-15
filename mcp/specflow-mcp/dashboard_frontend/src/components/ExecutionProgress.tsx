import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { connectWs } from '../api';
import { workspaceApi } from '../workspace-api';
import type { FlowTarget, FlowView } from '../lib/workspace';
import type { ExecutionProgress as Progress } from '../../../src/workspace/progress';
import { STAGE_LABELS, type StageId } from '../types';
import './execution-progress.css';

type Execution = FlowView['execution'];
type ProgressEvent = { type: string; target?: FlowTarget; progress?: Progress };
const labels: Record<string, string> = { preparing: 'Preparing repositories', starting: 'Starting Agent', reading: 'Reading repository context', tool: 'Working with tools', generating: 'Generating result', checking: 'Running checks', completed: 'Execution complete', failed: 'Execution failed', stopped: 'Execution stopped' };
const sameTarget = (a: FlowTarget, b?: FlowTarget) => a.specId === b?.specId && a.scope === b.scope && a.repoId === b.repoId;
export function acceptProgress(target: FlowTarget, execution: Execution, current: Progress | undefined, event: ProgressEvent): Progress | undefined {
  const next = event.progress;
  if (event.type !== 'workspace.progress' || !sameTarget(target, event.target) || execution.status !== 'running' || current?.finishedAt || !next || next.runId !== execution.runId) return current;
  if (current && (next.sequence <= current.sequence || next.stageId !== current.stageId || next.revision !== current.revision || next.phase !== current.phase)) return current;
  return next;
}
const seconds = (start: string, end: number) => Math.max(0, Math.floor((end - Date.parse(start)) / 1000));
const duration = (value: number) => Number.isFinite(value) ? Math.floor(value / 60).toString().padStart(2, '0') + ':' + (value % 60).toString().padStart(2, '0') : '—';

export function ExecutionProgress({ target, execution, stageId, agentName, children }: { target: FlowTarget | null; execution?: Execution; stageId?: StageId; agentName: string; children?: ReactNode }) {
  const identity = target ? [target.specId, target.scope, target.repoId ?? '', execution?.runId ?? execution?.progress?.runId ?? ''].join(':') : '';
  const [live, setLive] = useState<{ identity: string; progress?: Progress }>({ identity });
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(Date.now);
  const historyId = useId();
  const base = execution?.progress;
  const streamed = live.identity === identity ? live.progress : undefined;
  const progress = execution?.status === 'running' && streamed && streamed.runId === execution.runId && (!base || streamed.sequence > base.sequence) ? streamed : base;
  const current = useRef({ target, execution, progress, identity });
  current.current = { target, execution, progress, identity };
  useEffect(() => { setExpanded(false); setLive({ identity }); setNow(Date.now()); }, [identity]);
  useEffect(() => {
    if (!target || !execution || execution.status !== 'running') return;
    let active = true;
    const receive = (event: ProgressEvent) => {
      const state = current.current;
      if (!active || state.identity !== identity || !state.target || !state.execution) return;
      const next = acceptProgress(state.target, state.execution, state.progress, event);
      if (next !== state.progress) {
        // Update the ref immediately: multiple messages in one frame still obey sequence ordering.
        current.current = { ...state, progress: next };
        setLive({ identity, progress: next });
      }
    };
    const recover = () => {
      void workspaceApi.flow(target).then(flow => {
        if (flow.execution.progress) receive({ type: 'workspace.progress', target, progress: flow.execution.progress });
      }).catch(() => { /* Existing workflow connection reports/retries availability. */ });
    };
    // Recover only once subscribed, closing the gap between the HTTP snapshot and live events.
    const close = connectWs(receive, undefined, recover);
    return () => { active = false; close(); };
  }, [identity, execution?.status]);
  const startedAt = progress?.startedAt ?? execution?.startedAt;
  const finishedAt = progress?.finishedAt ?? execution?.finishedAt;
  const running = execution?.status === 'running' && !finishedAt;
  useEffect(() => {
    if (!running || !startedAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running, startedAt]);
  const end = finishedAt ? Date.parse(finishedAt) : running ? now : Date.parse(progress?.updatedAt ?? '');
  const supported = progress?.supported === true;
  const age = startedAt ? seconds(progress?.lastActivityAt ?? startedAt, now) : 0;
  const silent = running && supported && age > 60;
  const messages = progress?.messages.slice(-5) ?? [];
  const latest = messages.at(-1);
  const status = execution?.status;
  const generatingStage = progress?.stageId ?? stageId;
  const stateLabel = silent ? 'No recent activity' : status === 'failed' ? 'Execution failed' : status === 'interrupted' ? 'Execution stopped · interrupted' : status === 'waiting_review' ? 'Ready for review' : status === 'completed' ? 'Complete' : status === 'running' ? finishedAt ? 'Finalizing execution' : 'Generating ' + (generatingStage ? STAGE_LABELS[generatingStage] : '') : status === 'ready' ? 'Not started' : 'Loading';
  const tone = silent ? 'waiting' : status === 'failed' ? 'failed' : status === 'interrupted' ? 'stopped' : status === 'waiting_review' || status === 'completed' ? 'completed' : running ? 'running' : 'unavailable';
  return <section className={'glass ws-card ws-execution ws-progress' + (!startedAt ? ' ws-progress-compact' : '')} aria-label="Execution progress">
    <div className="ws-progress-top">
      <div className="ws-progress-overview">
        <div className="ws-progress-title"><span className="ws-progress-agent" aria-hidden="true">✦</span><strong>{agentName}</strong><span className={'ws-progress-state ' + tone}><span aria-hidden="true" />{stateLabel}</span></div>
        {(startedAt || running) && <div className="ws-progress-metrics"><span>Elapsed <time data-testid="execution-elapsed">{startedAt ? duration(seconds(startedAt, end)) : 'Unavailable'}</time></span><span>{!supported ? 'Activity data unavailable' : progress?.lastActivityAt ? running ? 'Last activity ' + (age < 60 ? age + 's' : duration(age)) + ' ago' : 'Last update at ' + duration(seconds(startedAt!, Date.parse(progress.lastActivityAt))) : 'No activity received yet'}</span>{supported && <span className="ws-progress-activity">{labels[progress!.activity] ?? progress!.activity}</span>}</div>}
      </div>
      <div className="ws-progress-actions">{children}</div>
    </div>
    {(startedAt || running) && <>
      <div className="ws-progress-latest"><span>Latest update</span><p aria-live="polite" aria-atomic="true">{latest?.text ?? (supported ? 'Waiting for the first public progress update.' : 'This Agent does not provide live activity updates. Elapsed time uses its recorded start time.')}</p></div>
      <div className="ws-progress-foot"><button className="ws-quiet" disabled={!messages.length} aria-expanded={expanded && messages.length > 0} aria-controls={historyId} onClick={() => setExpanded(value => !value)}>{expanded ? 'Hide recent updates' : 'Show recent updates'}{messages.length > 0 && ' · ' + messages.length}</button>{supported && <span>Output received · {progress!.outputChars.toLocaleString('en-US')} characters</span>}</div>
      {silent && <p className="ws-progress-note warning">No new activity has been received for over 60 seconds. This alone does not tell us whether the Agent is still working.</p>}
      {status === 'interrupted' && <p className="ws-progress-note">Execution was stopped. The last progress updates remain available.</p>}
      {status === 'failed' && <p className="ws-progress-note error">Execution failed. Review Execution details before starting again.</p>}
      <div id={historyId} className="ws-progress-history" hidden={!expanded || !messages.length}><div className="ws-progress-history-heading"><strong>Recent progress</strong><span>Last 5 public updates</span></div><ol>{messages.map((item, index) => <li key={item.at + ':' + index}><time dateTime={item.at}>{startedAt ? duration(seconds(startedAt, Date.parse(item.at))) : '—'}</time><span className="ws-progress-event-line" aria-hidden="true" /><p><span>{item.kind === 'agent' ? 'Agent' : 'Activity'}</span>{item.text}</p></li>)}</ol></div>
    </>}
  </section>;
}
