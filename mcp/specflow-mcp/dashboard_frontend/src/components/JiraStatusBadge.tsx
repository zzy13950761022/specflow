import { RetryIcon } from './icons';
import { useEffect, useRef, useState } from 'react';
import type { JiraStatusView } from '../../../src/workspace/jira-status-view';
import { workspaceApi } from '../workspace-api';
import { api } from '../api';
import './jira-status.css';
export function JiraStatusBadge({ specId, version, state: initialState }: { specId: string; version: number; state?: JiraStatusView }) {
  const [state, setState] = useState(initialState); const [loading, setLoading] = useState(false); const [refresh, setRefresh] = useState(0); const [authenticating, setAuthenticating] = useState(false); const sequence = useRef(0); const mounted = useRef(true); const previousRefresh = useRef(refresh);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    let controller: AbortController | undefined;
    const load = async (force: boolean) => {
      controller?.abort(); controller = new AbortController(); const current = controller; const request = ++sequence.current; setLoading(true);
      try { const value = await workspaceApi.jiraStatus(specId, force, current.signal); if (!current.signal.aborted && request === sequence.current) setState(value); }
      catch (error) { if (!current.signal.aborted && request === sequence.current) setState({ issueKey: initialState?.issueKey ?? '', status: null, error: error instanceof Error ? error.message : 'Unable to refresh Jira status.' }); }
      finally { if (!current.signal.aborted && request === sequence.current) setLoading(false); }
    };
    const force = previousRefresh.current !== refresh; previousRefresh.current = refresh; void load(force);
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void load(false); }, 30_000);
    const focus = () => { void load(false); }; window.addEventListener('focus', focus);
    return () => { controller?.abort(); clearInterval(timer); window.removeEventListener('focus', focus); };
  }, [specId, version, refresh]);
  if (state?.issueKey === null) return null;
  const name = state?.status?.name; const signIn = state?.failure === 'auth_required'; const busy = loading || authenticating;
  const tone = state?.status?.category === 'done' || /^(done|resolved|closed)$/i.test(name ?? '') ? 'done' : state?.status?.category === 'indeterminate' || /^in progress$/i.test(name ?? '') ? 'progress' : name ? 'neutral' : 'unavailable';
  const title = state?.error ?? (state?.checkedAt ? 'Jira status checked at ' + new Date(state.checkedAt).toLocaleTimeString() : 'Current status from Jira');
  const signInAndRefresh = async () => { setAuthenticating(true); try { await api.jiraAuthenticate(state?.profileId); if (mounted.current) setRefresh(value => value + 1); } catch (error) { if (mounted.current) setState(current => ({ ...current, issueKey: current?.issueKey ?? '', status: null, failure: 'auth_required', error: error instanceof Error ? error.message : 'Jira sign-in failed.' })); } finally { if (mounted.current) setAuthenticating(false); } };
  return <span className={'ws-jira-status ws-jira-status-' + tone} aria-label="Jira status" title={title}>
    {signIn ? <button disabled={busy} onClick={() => void signInAndRefresh()}>Jira · Sign in</button> : state?.issueUrl ? <a href={state.issueUrl} target="_blank" rel="noreferrer" aria-label={'Open ' + state.issueKey + ' in Jira'}><span className="ws-jira-status-dot" aria-hidden="true" />Jira · <span role="status">{name ?? 'Unavailable'}</span></a> : <span role="status">Jira · {state ? 'Unavailable' : '…'}</span>}
    {!signIn && <button className="ws-jira-status-refresh" aria-label="Refresh Jira status" title="Refresh Jira status" disabled={busy} onClick={() => setRefresh(value => value + 1)}><RetryIcon size={12} /></button>}
  </span>;
}
