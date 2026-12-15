import { describe, expect, it, vi, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ExecutionProgress, acceptProgress } from './ExecutionProgress';
import type { ExecutionProgress as Progress } from '../../../src/workspace/progress';

const target = { specId: 'spec-a', scope: 'shared' as const };
const progress: Progress = { runId: 'run-a', stageId: 'spec', revision: 0, phase: 'artifact', startedAt: '2026-11-19T00:00:00Z', updatedAt: '2026-11-19T00:00:05Z', lastActivityAt: '2026-11-19T00:00:05Z', supported: true, activity: 'reading', outputChars: 1234, sequence: 2, messages: [{ at: '2026-11-19T00:00:05Z', kind: 'agent', text: 'Checking the shared API contract.' }] };
const execution = { status: 'running' as const, runId: 'run-a', progress };
const event = { type: 'workspace.progress', target, progress: { ...progress, sequence: 3 } };
const render = () => renderToStaticMarkup(<ExecutionProgress target={target} stageId="spec" agentName="Codex" execution={execution}><button>Stop execution</button></ExecutionProgress>);
afterEach(() => vi.useRealTimers());

describe('execution progress stream isolation', () => {
  it('accepts only newer progress for this target, run and revision', () => {
    expect(acceptProgress(target, execution, progress, event)).toBe(event.progress);
    for (const invalid of [
      { ...event, type: 'workspace.updated' },
      { ...event, target: { ...target, specId: 'spec-b' } },
      { ...event, target: { ...target, scope: 'dev' as const, repoId: 'repo' } },
      ...[{ runId: 'previous-run' }, { sequence: 1 }, { sequence: 2 }, { revision: 1 }, { stageId: 'requirements' as const }].map(change => ({ ...event, progress: { ...event.progress, ...change } })),
    ]) expect(acceptProgress(target, execution, progress, invalid)).toBe(progress);
  });
  it('ignores delayed events after terminal state or final snapshot', () => {
    expect(acceptProgress(target, { ...execution, status: 'interrupted' }, progress, event)).toBe(progress);
    const final = { ...progress, finishedAt: progress.updatedAt };
    expect(acceptProgress(target, execution, final, event)).toBe(final);
  });
});

describe('execution progress presentation', () => {
  it('shows elapsed time, public summaries and output counts', () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-19T00:00:10Z'));
    const html = render();
    expect(html).toContain('00:10'); expect(html).toContain('Last activity 5s ago');
    expect(html).toContain('Checking the shared API contract.'); expect(html).toContain('1,234 characters');
    expect(html).toContain('Show recent updates'); expect(html).toContain('Stop execution');
  });
  it('reports silence honestly without asserting the agent is stuck', () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-19T00:01:06Z'));
    expect(render()).toContain('No recent activity');
    expect(render()).toContain('This alone does not tell us whether the Agent is still working.');
  });
  it('uses recorded start time when activity is unavailable', () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-19T00:00:10Z'));
    const html = renderToStaticMarkup(<ExecutionProgress target={target} stageId="spec" agentName="Other Agent" execution={{ status: 'running', runId: 'legacy', startedAt: progress.startedAt }} />);
    expect(html).toContain('00:10'); expect(html).toContain('Activity data unavailable');
    expect(html).not.toContain('Last activity'); expect(html).not.toContain('No recent activity');
  });
  it('freezes elapsed at the final timestamp and retains the last summary', () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-19T00:05:00Z'));
    const html = renderToStaticMarkup(<ExecutionProgress target={target} stageId="spec" agentName="Codex" execution={{ ...execution, status: 'failed', finishedAt: '2026-11-19T00:00:12Z', progress: { ...progress, finishedAt: '2026-11-19T00:00:12Z' } }} />);
    expect(html).toContain('00:12'); expect(html).toContain('Execution failed');
    expect(html).toContain(progress.messages[0].text); expect(html).not.toContain('No recent activity');
  });
});

it('shows the E2E display label while generating test design', () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-19T00:00:06Z'));
  const e2eProgress: Progress = { ...progress, stageId: 'e2e_design' };
  const html = renderToStaticMarkup(<ExecutionProgress target={{ specId: 'spec-a', scope: 'e2e' }} stageId="e2e_design" agentName="Codex" execution={{ ...execution, progress: e2eProgress }} />);
  expect(html).toContain('Generating test design');
  expect(html).not.toContain('E2E_DESIGN');
});
