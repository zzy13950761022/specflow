import { createHash } from 'node:crypto';
import { z } from 'zod';

export const DOCUMENTS = Object.freeze({
  requestTimeoutMs: 20_000, overallTimeoutMs: 45_000, searchK: 10, maxConcepts: 3, maxDocuments: 6,
  maxDocumentChars: 24_000,
});

export interface DocumentationProviderConfig {
  serverName: string; searchTool: string; readTool: string; allowedOrigins: string[];
}
const ToolName = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/);
export function loadDocumentationProvider(env: NodeJS.ProcessEnv = process.env): DocumentationProviderConfig | null {
  const serverName = env.SPECFLOW_DOCUMENTS_MCP_SERVER?.trim();
  if (!serverName) return null;
  const allowedOrigins = (env.SPECFLOW_DOCUMENTS_ALLOWED_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean);
  if (!allowedOrigins.length || allowedOrigins.length > 50) throw new Error('Configure at least one allowed HTTPS documentation origin.');
  const origins = [...new Set(allowedOrigins.map(value => {
    let url: URL;
    try { url = new URL(value); } catch { throw new Error('Documentation origins must be valid HTTPS origins.'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('Documentation origins must be HTTPS origins without paths or credentials.');
    }
    return url.origin;
  }))];
  return { serverName: ToolName.parse(serverName), searchTool: ToolName.parse(env.SPECFLOW_DOCUMENTS_SEARCH_TOOL ?? 'search'),
    readTool: ToolName.parse(env.SPECFLOW_DOCUMENTS_READ_TOOL ?? 'read_document'), allowedOrigins: origins };
}

export interface SourceIdentity {
  sourceId: string; documentId: string | null; source: 'documentation'; title: string; url: string; provider: string; version: string | null;
}
export interface CatalogEntry { source: SourceIdentity & { documentId: string }; queryIndex: number; rank: number }
export interface FetchedDocument {
  source: SourceIdentity & { documentId: string }; markdown: string; contentHash: string; contentLength: number; verifiedAt: string;
}
export function sourceIdFor(url: string): string {
  return createHash('sha256').update(new URL(url).toString()).digest('hex');
}
export function parseDocumentSource(title: string, rawUrl: string, documentId: string | null, allowedOrigins?: readonly string[], provider = 'mcp', version: string | null = null): SourceIdentity {
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new Error('Documentation source URL is invalid'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || rawUrl.length > 2048 ||
      !title.trim() || title.length > 500 || /[\r\n\[\]]/.test(title) ||
      allowedOrigins && !allowedOrigins.includes(url.origin)) {
    throw new Error('Documentation source is outside the configured HTTPS boundary');
  }
  if (documentId !== null && (documentId.length < 1 || documentId.length > 512)) throw new Error('Documentation ID is invalid');
  return { sourceId: sourceIdFor(url.toString()), documentId, source: 'documentation', title: title.trim(), url: url.toString(), provider, version };
}
