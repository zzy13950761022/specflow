import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { AgentSettingsStore } from '../automation/agent-settings.js';
import { discoverAgentMcp, type McpConnection, type McpDiscoveryOptions } from '../integrations/agent-mcp-config.js';
import type { AgentProfile } from '../core/agent-profile.js';
import { abortable, retryTransient } from './document-retry.js';
import { DOCUMENTS, loadDocumentationProvider, parseDocumentSource, type CatalogEntry, type DocumentationProviderConfig, type FetchedDocument } from './source.js';

const SearchResponse = z.object({ results: z.array(z.object({ id: z.string().trim().min(1).max(512), title: z.string().trim().min(1).max(500),
  url: z.string().url().max(2048), version: z.string().trim().max(200).optional() }).strict()).max(100) }).strict();
const ReadResponse = z.object({ id: z.string().trim().min(1).max(512), title: z.string().trim().min(1).max(500),
  url: z.string().url().max(2048), content: z.string().min(1).max(DOCUMENTS.maxDocumentChars), version: z.string().trim().max(200).optional() }).strict();
export interface DocumentsRun { search(concepts: string[]): Promise<CatalogEntry[]>; fetch(entries: CatalogEntry[]): Promise<FetchedDocument[]> }
interface SettingsReader { load(): ReturnType<AgentSettingsStore['load']> }
export interface DocumentsClientOptions { env?: NodeJS.ProcessEnv; discovery?: McpDiscoveryOptions; settings?: SettingsReader; requestTimeoutMs?: number; overallTimeoutMs?: number }
function resultPayload(result: Record<string, unknown>): unknown {
  if (result.isError) throw new Error('Configured documentation MCP rejected the request.');
  if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  const text = Array.isArray(result.content)
    ? result.content
        .filter((item): item is { type: 'text'; text: string } => Boolean(
          item && typeof item === 'object' &&
          (item as { type?: unknown }).type === 'text' &&
          typeof (item as { text?: unknown }).text === 'string',
        ))
        .map(item => item.text)
        .join('\n')
    : '';
  try { return JSON.parse(text); } catch { throw new Error('Configured documentation MCP returned an unsupported response.'); }
}
export class DocumentsMcpClient {
  constructor(private options: DocumentsClientOptions = {}) {}
  createRun(callerSignal: AbortSignal): DocumentsRun {
    callerSignal.throwIfAborted(); let remaining = this.options.overallTimeoutMs ?? DOCUMENTS.overallTimeoutMs;
    const withBudget = async <T>(body: (signal: AbortSignal, config: DocumentationProviderConfig, connection: McpConnection, profile: AgentProfile) => Promise<T>): Promise<T> => {
      if (remaining <= 0) throw new Error('Documentation provider time budget exhausted.');
      const started = performance.now(), signal = AbortSignal.any([callerSignal, AbortSignal.timeout(Math.max(1,Math.floor(remaining)))]);
      try {
        const env = this.options.env ?? process.env, config = loadDocumentationProvider(env);
        if (!config) throw new Error('Configure a documentation MCP server and allowed HTTPS origins to enable document search.');
        const settings = await (this.options.settings ?? new AgentSettingsStore()).load();
        const profile = settings.profiles.find(item => item.id === settings.defaultProfileId);
        if (!profile) throw new Error('Set a default Agent before searching configured documentation.');
        const discovery = await discoverAgentMcp(profile,[config.serverName],{...this.options.discovery,env:{...env,...this.options.discovery?.env}});
        const connection = discovery.connections?.[config.serverName];
        if (!connection) throw new Error(discovery.message ?? 'Configure the selected documentation MCP in the default Agent.');
        return await this.connected(connection,signal,config,profile,body);
      } finally { remaining -= performance.now() - started; }
    };
    return {
      search: concepts => withBudget(async (signal,config,connection,profile) => {
        if (concepts.length > DOCUMENTS.maxConcepts) throw new Error('Documentation query count exceeds the configured limit.');
        const output: CatalogEntry[] = [], ids = new Map<string,string>();
        await this.withClient(connection,signal,async client => {
          await this.requireTools(client,config.searchTool,config.readTool,signal);
          for (const [queryIndex,query] of concepts.entries()) {
            const response = SearchResponse.parse(resultPayload(await this.call(client,config.searchTool,{query},signal,'Documentation search')));
            for (const [index,hit] of response.results.slice(0,DOCUMENTS.searchK).entries()) {
              let source; try { source = parseDocumentSource(hit.title,hit.url,hit.id,config.allowedOrigins,config.serverName,hit.version ?? null); } catch { continue; }
              const previous = ids.get(hit.id);
              if (previous && previous !== source.sourceId) throw new Error('Documentation provider returned an ambiguous document ID.');
              ids.set(hit.id,source.sourceId);
              if (!output.some(entry => entry.source.sourceId === source.sourceId)) output.push({source:source as CatalogEntry['source'],queryIndex,rank:index+1});
            }
          }
        });
        return output;
      }),
      fetch: entries => withBudget(async (signal,config,connection) => {
        if (entries.length > DOCUMENTS.maxDocuments) throw new Error('Document selection exceeds the configured limit.');
        const output = new Array<FetchedDocument>(entries.length); let next = 0;
        await this.withClient(connection,signal,async client => {
          await this.requireTools(client,config.searchTool,config.readTool,signal);
          await Promise.all(Array.from({length:Math.min(2,entries.length)},async () => {
            while (next < entries.length) {
              const index = next++, entry = entries[index], id = entry.source.documentId;
              if (!id) throw new Error('Documentation ID is missing.');
              const response = ReadResponse.parse(resultPayload(await this.call(client,config.readTool,{id},signal,'Document read')));
              const source = parseDocumentSource(response.title,response.url,response.id,config.allowedOrigins,entry.source.provider,response.version ?? null);
              if (source.documentId !== id || source.sourceId !== entry.source.sourceId || source.url !== entry.source.url || source.title !== entry.source.title) {
                throw new Error('Document identity changed between search and read.');
              }
              output[index] = {source:source as FetchedDocument['source'],markdown:response.content,contentHash:createHash('sha256').update(response.content).digest('hex'),
                contentLength:response.content.length,verifiedAt:new Date().toISOString()};
            }
          }));
        });
        return output;
      }),
    };
  }
  private async connected<T>(connection: McpConnection,signal: AbortSignal,config: DocumentationProviderConfig,profile: AgentProfile,body: (signal:AbortSignal,config:DocumentationProviderConfig,connection:McpConnection,profile:AgentProfile)=>Promise<T>): Promise<T> {
    const result = await body(signal,config,connection,profile); return result;
  }
  private async withClient<T>(connection:McpConnection,signal:AbortSignal,body:(client:Client)=>Promise<T>):Promise<T> {
    const client = new Client({name:'specflow-documents',version:'1.0.0'}), transport = new StdioClientTransport({...connection,stderr:'pipe'});
    transport.stderr?.on('data',()=>{});
    try { await abortable(client.connect(transport,{timeout:this.options.requestTimeoutMs ?? DOCUMENTS.requestTimeoutMs}),signal); return await body(client); }
    finally { await client.close().catch(()=>{}); await transport.close().catch(()=>{}); }
  }
  private async requireTools(client:Client,searchTool:string,readTool:string,signal:AbortSignal):Promise<void> {
    const {tools} = await abortable(client.listTools({}, {timeout:this.options.requestTimeoutMs ?? DOCUMENTS.requestTimeoutMs}),signal);
    if (!tools.some(tool=>tool.name===searchTool) || !tools.some(tool=>tool.name===readTool)) throw new Error('Configured documentation MCP must expose the configured search and read tools.');
  }
  private async call(client:Client,name:string,args:Record<string,unknown>,signal:AbortSignal,label:string):Promise<Record<string,unknown>> {
    const timeout = this.options.requestTimeoutMs ?? DOCUMENTS.requestTimeoutMs;
    return retryTransient(async()=>abortable(client.callTool({name,arguments:args},undefined,{timeout}),AbortSignal.any([signal,AbortSignal.timeout(timeout)])),signal,label);
  }
}
