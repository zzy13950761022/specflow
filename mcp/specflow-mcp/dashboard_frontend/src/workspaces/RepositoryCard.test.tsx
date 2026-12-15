import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { RepositoryCard } from './RepositoryCard';

const repository = { repoId: 'repo-123', name: 'service', url: 'https://example.com/service.git' };
it('shows failure and accessible retry/delete icon buttons only for a failed repository', () => {
  const html = renderToStaticMarkup(<RepositoryCard repository={{ ...repository, syncStatus: 'failed' }} busy={false} onRetry={() => {}} onRemove={() => {}} />);
  expect(html).toContain('Initialization failed');
  expect(html).toContain('aria-label="Retry initialization for service"');
  expect(html).toContain('aria-label="Remove service"');
  expect(html.match(/<button/g)).toHaveLength(2);
  expect(html.match(/<svg/g)).toHaveLength(2);
});
it.each(['synced', 'initializing', undefined] as const)('does not offer failed-repository actions for %s status', syncStatus => {
  const html = renderToStaticMarkup(<RepositoryCard repository={{ ...repository, syncStatus }} busy={false} onRetry={() => {}} onRemove={() => {}} />);
  expect(html).not.toContain('<button');
  expect(html).not.toContain('Initialization failed');
  if (syncStatus === 'initializing') expect(html).toContain('Initializing');
});
