import { describe, expect, it } from 'vitest';
import { repositoryName, repositoryUrlIdentity, validRepositoryUrl } from '../../../src/workspace/repository-url';

describe('URL-derived repository labels', () => {
  it('uses the same name for HTTPS, SSH and trailing-slash aliases', () => {
    const urls = ['https://example.com/team/Billing.git/', 'ssh://git@example.com/team/billing.git', 'git@example.com:team/billing.git'];
    expect(urls.map(repositoryName)).toEqual(['billing', 'billing', 'billing']);
    expect(new Set(urls.map(repositoryUrlIdentity)).size).toBe(1);
  });
  it('supports local repositories and rejects invalid, credential-bearing query or fragment URLs', () => {
    expect(repositoryName('/tmp/Service.git/')).toBe('service');
    expect(repositoryUrlIdentity('/tmp/service.git/')).toBe(repositoryUrlIdentity('file:///tmp/service.git'));
    for (const url of ['https://example.com/team/app.git', 'git@example.com:team/app.git', '/tmp/app.git']) expect(validRepositoryUrl(url)).toBe(true);
    for (const url of ['not a URL', 'http://example.com/app', 'https://example.com/', 'https://example.com/app?token=secret', 'https://example.com/app#part', '-repo']) expect(validRepositoryUrl(url)).toBe(false);
  });
});
