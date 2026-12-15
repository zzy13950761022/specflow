import { expect, it } from 'vitest';
import { loadDocumentationProvider, parseDocumentSource, sourceIdFor } from './source.js';

const origin = 'https://docs.example.test';
it('loads only an explicitly configured generic documentation MCP and HTTPS origin list', () => {
  expect(loadDocumentationProvider({})).toBeNull();
  expect(loadDocumentationProvider({ SPECFLOW_DOCUMENTS_MCP_SERVER: 'example-docs', SPECFLOW_DOCUMENTS_ALLOWED_ORIGINS: origin }))
    .toEqual({ serverName: 'example-docs', searchTool: 'search', readTool: 'read_document', allowedOrigins: [origin] });
});
it.each([
  'http://docs.example.test', 'https://user:pass@docs.example.test', 'https://docs.example.test/path',
])('rejects an invalid documentation origin %s', allowedOrigin => {
  expect(() => loadDocumentationProvider({ SPECFLOW_DOCUMENTS_MCP_SERVER: 'example-docs', SPECFLOW_DOCUMENTS_ALLOWED_ORIGINS: allowedOrigin })).toThrow(/HTTPS origin/i);
});
it('derives a stable provider-neutral identity for an allowlisted document', () => {
  const source = parseDocumentSource('Example API guide', origin + '/guides/api', 'api-guide', [origin], 'example-docs', 'v2');
  expect(source).toMatchObject({ sourceId: sourceIdFor(source.url), source: 'documentation', documentId: 'api-guide', provider: 'example-docs', version: 'v2' });
});
it.each([
  'http://docs.example.test/guide', 'https://user:pass@docs.example.test/guide',
  'https://outside.example.test/guide', 'https://docs.example.test/guide#fragment',
])('rejects a source outside the configured HTTPS boundary: %s', url => {
  expect(() => parseDocumentSource('Example guide', url, 'guide', [origin])).toThrow(/configured HTTPS boundary/i);
});
it('rejects a title that can escape the generated Markdown link', () => {
  expect(() => parseDocumentSource('Guide](https://outside.example.test)', origin + '/guide', 'guide', [origin])).toThrow(/configured HTTPS boundary/i);
});
