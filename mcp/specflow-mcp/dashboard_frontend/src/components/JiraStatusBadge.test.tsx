import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { JiraStatusBadge } from './JiraStatusBadge';
it('shows Jira status verbatim in a compact link without synchronization panels', () => {
  const html = renderToStaticMarkup(<JiraStatusBadge specId="TEST-1" version={0} state={{ issueKey: 'TEST-1', issueUrl: 'https://jira.example.test/browse/TEST-1', status: { name: 'Custom QA', category: 'indeterminate' } }} />);
  expect(html).toContain('Custom QA'); expect(html).toContain('https://jira.example.test/browse/TEST-1'); expect(html).not.toContain('<section'); expect(html).not.toContain('Synced');
});
it('does not invent a remote state when Jira lookup needs sign-in', () => {
  const html = renderToStaticMarkup(<JiraStatusBadge specId="TEST-1" version={0} state={{ issueKey: 'TEST-1', status: null, failure: 'auth_required' }} />);
  expect(html).toContain('Sign in'); expect(html).not.toContain('In Progress'); expect(html).not.toContain('Done');
});
