import { describe, expect, it } from 'vitest';
import { canStart, filterSpecs, flowUrl } from './workspace';

describe('workspace navigation and execution guards', () => {
  it('encodes immutable spec and repo identifiers independently', () => {
    expect(flowUrl({ specId: 'T--uuid', scope: 'shared' })).toBe('/api/workspace/specs/T--uuid/shared');
    expect(flowUrl({ specId: 'T--uuid', scope: 'dev', repoId: 'frontend' })).toBe('/api/workspace/specs/T--uuid/dev/frontend');
  });
  it('requires mapping and current shared context for every Dev start', () => {
    const view: any = { target: { scope: 'dev' }, runnerAvailable: true, mapping: { valid: true }, execution: { status: 'ready' }, sharedStale: false, pendingApprovals: [] };
    expect(canStart(view)).toBe(true);
    expect(canStart({ ...view, mapping: { valid: false } })).toBe(false);
    expect(canStart({ ...view, sharedStale: true })).toBe(false);
    expect(canStart({ ...view, execution: { status: 'running' } })).toBe(false);
    expect(canStart({ ...view, pendingApprovals: [{}] })).toBe(false);
    expect(canStart({ ...view, target: { scope: 'shared' }, mapping: null })).toBe(true);
  });
  it('searches and filters the already unified visible list without collapsing ticket duplicates', () => {
    const rows: any[] = [
      { metadata: { ticketId: 'T-1', title: 'Coupon', updatedAt: '2026-02' }, shared: { completed: false, execution: { status: 'waiting_review' } } },
      { metadata: { ticketId: 'T-1', title: 'Coupon local', updatedAt: '2026-03' }, shared: { completed: true, execution: { status: 'completed' } } },
    ];
    expect(filterSpecs(rows, 'coupon', 'all', 'updated')).toHaveLength(2);
    expect(filterSpecs(rows, 'T-1', 'completed', 'updated')[0].metadata.title).toBe('Coupon local');
  });
  it('includes failed approval publication in the Failed filter while execution waits for review', () => {
    const row: any = { metadata: { ticketId: 'T-1', title: 'Coupon', updatedAt: '2026-03' }, shared: { completed: false, execution: { status: 'waiting_review' }, pendingApprovals: [{ status: 'failed' }] } };
    expect(filterSpecs([row], '', 'failed', 'updated')).toHaveLength(1);
  });
});

it('addresses E2E without repo mapping and blocks stale shared context', () => {
  expect(flowUrl({ specId: 'T--uuid', scope: 'e2e' })).toBe('/api/workspace/specs/T--uuid/e2e');
  const view: any = { target: { scope: 'e2e' }, runnerAvailable: true, mapping: null, execution: { status: 'ready' }, sharedStale: false, pendingApprovals: [] };
  expect(canStart(view)).toBe(true);
  expect(canStart({ ...view, sharedStale: true })).toBe(false);
});
