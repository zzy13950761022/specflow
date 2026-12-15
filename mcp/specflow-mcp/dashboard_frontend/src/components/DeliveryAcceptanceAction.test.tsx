import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { DeliveryAcceptanceForm } from './DeliveryAcceptanceAction';
import type { JiraMilestonesState } from '../../../src/workspace/jira-milestones';
const state: JiraMilestonesState = { binding: { enabled: true, version: 'v1', issueKey: 'TEST-1', documentBaseUrl: 'https://github.com/team/specs', enabledAt: 'now' }, digest: 'a'.repeat(64), progressEligible: true, delivery: { ready: true, acceptanceEligible: true, blockers: [], repositories: [{ repoId: 'code', name: 'Code', ready: true, acceptanceEligible: true, blockers: [] }], readyToken: 'ready', acceptanceToken: 'accept' }, mapping: {}, acceptance: null, jobs: [] };
it('preserves explicit confirmation and evidence for every repository inside the acceptance dialog', () => {
  const html = renderToStaticMarkup(<DeliveryAcceptanceForm state={state} busy={false} onCancel={() => {}} onSubmit={async () => {}} onRetry={async () => {}} />);
  expect(html).toContain('Delivery evidence for Code'); expect(html).toContain('type="checkbox"'); expect(html).toContain('accept the requirement'); expect(html).toContain('Accept delivery and complete Jira'); expect(html).toContain('disabled=""');
});
it('never offers replay for an uncertain completion write', () => {
  const html = renderToStaticMarkup(<DeliveryAcceptanceForm state={{ ...state, acceptance: { id: 'accept', requestId: 'r', inputDigest: 'd', token: 't', actor: 'human', at: 'now', current: true, deliveries: [] }, jobs: [{ id: 'b'.repeat(64), specId: 'TEST-1', milestone: 'done', token: 't', binding: state.binding!, status: 'uncertain', attempts: 1, createdAt: 'now', updatedAt: 'now' }] }} busy={false} onCancel={() => {}} onSubmit={async () => {}} onRetry={async () => {}} />);
  expect(html).toContain('Check Jira'); expect(html).not.toContain('Retry Jira update'); expect(html).not.toContain('Accept delivery and complete Jira');
});
