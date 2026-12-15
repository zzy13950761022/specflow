import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApprovalStatusBar } from './ApprovalStatusBar';
import type { FlowView } from '../lib/workspace';

const pending = { eventId: 'approval-1', stageId: 'spec' as const, revision: 0, status: 'prepared' };
const render = (busy: boolean, intents: FlowView['pendingApprovals'] = [pending]) => renderToStaticMarkup(<ApprovalStatusBar busy={busy} pendingApprovals={intents} retryDisabled={false} onRetry={() => {}} />);

describe('approval status bar', () => {
  it('shows approval progress before an intent exists and places the archive hint in that status', () => {
    const html = render(true, []);
    expect(html).toContain('role="status"'); expect(html).toContain('Approving…');
    expect(html).toContain('Non-English drafts need to be translated for the archive. This may take some time.');
    expect(html).not.toContain('ws-error'); expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('Retry approval');
  });
  it('keeps prepared approvals informational and offers recovery when no request is active', () => {
    const html = render(false);
    expect(html).toContain('role="status"'); expect(html).toContain('Approval pending');
    expect(html).toContain('Retry approval'); expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('ws-approval-status--failed');
  });
  it('keeps actual failures visible but switches to progress while retrying', () => {
    const failed = { ...pending, status: 'failed', error: 'Push rejected' };
    const html = render(false, [failed]);
    expect(html).toContain('role="alert"'); expect(html).toContain('Push rejected');
    expect(html).toContain('ws-approval-status--failed'); expect(html).toContain('Retry approval');
    const retrying = render(true, [failed]);
    expect(retrying).toContain('Approving…'); expect(retrying).not.toContain('Push rejected');
    expect(retrying).not.toContain('Retry approval');
  });
  it('renders nothing when approval has finished', () => {
    expect(render(false, [])).toBe('');
  });
  it('explains signature recovery while keeping raw errors collapsed and offering one retry', () => {
    for (const error of ['GH013: Commits must have verified signatures', 'Git commit signing failed']) {
      const html = render(false, [{ ...pending, status: 'failed', error }]);
      expect(html).toContain('GitHub requires verified commit signatures.');
      expect(html).toContain('retry the same approval.');
      expect(html).toContain('Jira comments are sent after publication succeeds.');
      expect(html).toContain('<details><summary>Publication error details</summary>');
      expect(html).toContain(error);
      expect(html.match(/Retry approval/g)).toHaveLength(1);
      const retrying = render(true, [{ ...pending, status: 'failed', error }]);
      expect(retrying).toContain('Approving…');
      expect(retrying).not.toContain(error);
      expect(retrying).not.toContain('Publication error details');
    }
  });
});
