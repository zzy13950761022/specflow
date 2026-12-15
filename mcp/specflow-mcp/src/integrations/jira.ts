import { promises as fs } from 'fs';
import { isAbsolute } from 'path';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { AgentSettingsStore } from '../automation/agent-settings.js';
import { discoverAgentJira } from './agent-jira-config.js';
import { parseJiraStatus, parseJiraTransitions, sameStatus, type JiraIssueStatus, type JiraStatusWorkflow } from './jira-status.js';

const Connection = z.object({
  command: z.string().min(1), args: z.array(z.string()).default([]),
  cwd: z.string().refine(isAbsolute).optional(), env: z.record(z.string()).optional(),
});
const Config = Connection.extend({
  serverName: z.string().min(1).max(128),
  instanceUrl: z.string().url().refine(value => new URL(value).protocol === 'https:'),
  authTool: z.string().min(1).max(128).optional(),
}).strict();
const Issue = z.object({ key: z.string(), summary: z.string().trim().min(1).max(1000), description: z.string().nullable().optional() });
export const JiraTicketId = z.string().trim().transform(value => value.toUpperCase()).pipe(z.string().regex(/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/, 'Enter a Jira Ticket ID such as PROJECT-123.').max(100));

export class JiraImportError extends Error {
  constructor(message: string, readonly code?: 'AUTH_REQUIRED') { super(message); }
}
export interface JiraWritebackIdentity { profileId: string; instanceId: string; connectionId: string }
export type JiraWriteFailure = 'blocked' | 'auth_required' | 'retryable' | 'uncertain';
export class JiraWritebackError extends Error {
  constructor(readonly status: JiraWriteFailure, message: string) { super(message); }
}
const signInRequired = () => new JiraImportError('The configured Jira MCP requires authentication. Update its credentials, then retry.', 'AUTH_REQUIRED');

function toolText(result: Record<string, unknown>) {
  return Array.isArray(result.content) ? result.content.filter(item => item.type === 'text').map(item => item.text).join('\n') : '';
}
function normalizeIssue(result: Record<string, unknown>, text: string) {
  let data: unknown;
  try { data = result.structuredContent ?? JSON.parse(text); }
  catch {
    // Some Jira MCPs return formatted text instead of structured issue JSON.
    // Extract only the summary and description from the documented response shape.
    const body = text.split('\n\nComments:')[0];
    const match = /^([A-Z][A-Z0-9_]*-[1-9][0-9]*): ([^\n]+)\n- Type: [^\n]*\n- Status: [^\n]*\n- Created: [^\n]*\n- Description: ([\s\S]*)\n- Creator: [^\n]*\n- Assignee: [^\n]*([\s\S]*)$/.exec(body);
    if (match) {
      // With explicit fields, upstream repeats description and summary after
      // the common metadata. Accept only matching copies, never arbitrary fields.
      const suffixes = ['', '\n- Summary: ' + match[2], '\n- Description: ' + match[3] + '\n- Summary: ' + match[2]];
      if (suffixes.includes(match[4])) data = { key: match[1], summary: match[2], description: match[3] === 'No description' ? '' : match[3] };
    }
  }
  if (data && typeof data === 'object' && 'fields' in data) {
    const raw = data as { key: unknown; fields: { summary?: unknown; description?: unknown } };
    data = { key: raw.key, summary: raw.fields?.summary, description: raw.fields?.description };
  }
  const issue = Issue.safeParse(data);
  if (!issue.success) throw new JiraImportError('Jira returned an unsupported issue response. Expected a summary and text description.');
  return issue.data;
}

export class JiraIntegration {
  private authentication: { key: string; promise: Promise<{ authenticated: true }> } | null = null;
  constructor(private source: AgentSettingsStore | string = new AgentSettingsStore(), private timeoutMs = 20_000, private authTimeoutMs = 420_000) {}
  private async discovery(): Promise<{ config?: z.infer<typeof Config>; profileId?: string; message?: string }> {
    if (typeof this.source === 'string') {
      try { return { config: Config.parse(JSON.parse(await fs.readFile(this.source, 'utf8'))) }; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
        throw new JiraImportError('Jira MCP configuration is invalid or unreadable.');
      }
    }
    const settings = await this.source.load().catch(() => { throw new JiraImportError('Cannot read Agent settings. Check the saved default Agent configuration.'); });
    const profile = settings.profiles.find(item => item.id === settings.defaultProfileId);
    if (!profile) return { message: 'Set a default Agent in Agent settings before importing from Jira.' };
    const result = await discoverAgentJira(profile);
    return { ...(result.config ? { config: Config.parse(result.config) } : {}), profileId: profile.id, ...(result.message ? { message: result.message } : {}) };
  }
  private async config(expectedProfileId?: string) {
    const result = await this.discovery();
    if (expectedProfileId && expectedProfileId !== result.profileId) throw new JiraImportError('Default Agent changed. Reopen this dialog before importing from Jira.');
    if (!result.config) throw new JiraImportError(result.message ?? 'Configure a Jira MCP in the default Agent before importing from Jira.');
    return result.config;
  }
  async status() {
    const { config, profileId, message } = await this.discovery();
    return { configured: !!config, ...(config ? { authenticationAvailable: true } : {}), ...(profileId ? { profileId } : {}), ...(message ? { message } : {}) };
  }
  private async connected<T>(config: z.infer<typeof Connection>, work: (client: Client) => Promise<T>) {
    const client = new Client({ name: 'specflow-jira-import', version: '1.0.0' });
    const transport = new StdioClientTransport({ ...config, stderr: 'pipe' });
    // Raw stderr can contain credentials, cookies or private Jira metadata.
    transport.stderr?.on('data', () => {});
    try {
      await client.connect(transport, { timeout: this.timeoutMs });
      return await work(client);
    } finally { await client.close().catch(() => {}); await transport.close().catch(() => {}); }
  }
  async authenticate(expectedProfileId?: string) {
    const config = await this.config(expectedProfileId);
    const key = createHash('sha256').update(JSON.stringify(config)).digest('hex');
    if (this.authentication?.key === key) return this.authentication.promise;
    const authentication = { key, promise: this.verifyConnection(config) };
    this.authentication = authentication;
    try { return await authentication.promise; }
    finally { if (this.authentication === authentication) this.authentication = null; }
  }
  private async verifyConnection(config:z.infer<typeof Config>):Promise<{authenticated:true}>{
    return this.connected(this.connection(config),async client=>{
      const {tools}=await client.listTools({}, {timeout:this.timeoutMs});
      if(config.authTool){
        const tool=tools.find(item=>item.name===config.authTool);
        if(!tool||tool.inputSchema.required?.length)throw new JiraImportError('The configured Jira authentication tool is unavailable or requires unsupported arguments.');
        const result=await client.callTool({name:config.authTool,arguments:{}},undefined,{timeout:this.timeoutMs});
        if(result.isError)throw new JiraImportError('Jira MCP authentication failed. Update its credentials and retry.');
      }
      return {authenticated:true};
    });
  }
  private connection(config:z.infer<typeof Config>):z.infer<typeof Connection>{
    const {serverName:_serverName,instanceUrl:_instanceUrl,authTool:_authTool,...connection}=config;return connection;
  }
  private writeIdentity(config: z.infer<typeof Config>, profileId?: string): JiraWritebackIdentity {
    if (!profileId) throw new JiraWritebackError('blocked', 'Select a default Agent with a configured Jira MCP before writing approval comments.');
    const instanceId = config.instanceUrl.replace(/\/+$/, '');
    const connectionId = createHash('sha256').update(JSON.stringify({ profileId, serverName:config.serverName, instanceId, command: config.command, args: config.args, cwd: config.cwd })).digest('hex');
    return { profileId, instanceId, connectionId };
  }
  private async commentTool(client: Client) {
    const { tools } = await client.listTools({}, { timeout: this.timeoutMs });
    const tool = tools.find(item => item.name === 'add_comment');
    const properties = tool?.inputSchema.properties;
    const keyArgument = properties?.issue_key ? 'issue_key' : properties?.issueKey ? 'issueKey' : undefined;
    if (!keyArgument || !properties?.comment || tool?.inputSchema.required?.some(name => ![keyArgument, 'comment'].includes(name))) {
      throw new JiraWritebackError('blocked', 'The configured Jira MCP does not provide a supported add_comment tool.');
    }
    return keyArgument;
  }
  /** Read-only discovery; does not authenticate or mutate Jira. */
  async writebackIdentity(): Promise<JiraWritebackIdentity> {
    const { config, profileId, message } = await this.discovery();
    if (!config) throw new JiraWritebackError('blocked', message ?? 'Configure Jira MCP before writing approval comments.');
    return this.writeIdentity(config, profileId);
  }
  private async statusConnection(expected: JiraWritebackIdentity) {
    const { config, profileId } = await this.discovery();
    if (!config || JSON.stringify(this.writeIdentity(config, profileId)) !== JSON.stringify(expected)) throw new JiraWritebackError('blocked', 'Jira connection or default Agent changed. The frozen status request cannot be retargeted.');
    return this.connection(config);
  }
  private statusError(result: Record<string, unknown>, sent = false) {
    if (!result.isError) return;
    const text = toolText(result);
    if (/^(?:AUTH_REQUIRED|HTTP\s+401)(?:\b|:)/i.test(text)) throw new JiraWritebackError('auth_required', 'The configured Jira MCP requires authentication. Update its credentials and retry.');
    if (/^HTTP\s+(?:400|403|404)(?:\b|:)/i.test(text)) throw new JiraWritebackError('blocked', 'Jira rejected the status request. Check ticket permissions and workflow requirements.');
    if (/^HTTP\s+429(?:\b|:)/i.test(text)) throw new JiraWritebackError('retryable', 'Jira rate limit reached. Wait before retrying.');
    throw new JiraWritebackError(sent ? 'uncertain' : 'retryable', sent ? 'Jira transition result is unknown. Check Jira; replay is disabled.' : 'Jira status lookup failed. Check the MCP connection and retry.');
  }
  private statusTool(tools: Awaited<ReturnType<Client['listTools']>>['tools'], name: string, extra: string[] = []) {
    const tool = tools.find(item => item.name === name);
    const properties = tool?.inputSchema.properties;
    const keyArgument = properties?.issue_key ? 'issue_key' : properties?.issueKey ? 'issueKey' : undefined;
    if (!keyArgument || extra.some(arg => !properties?.[arg]) || tool?.inputSchema.required?.some(arg => ![keyArgument, ...extra].includes(arg))) throw new JiraWritebackError('blocked', 'The configured Jira MCP does not provide a supported ' + name + ' tool.');
    return { keyArgument, properties };
  }
  private async readStatus(client: Client, tools: Awaited<ReturnType<Client['listTools']>>['tools'], key: string) {
    const { keyArgument, properties } = this.statusTool(tools, 'get_issue');
    const result = await client.callTool({ name: 'get_issue', arguments: { [keyArgument]: key, ...(properties?.fields ? { fields: 'status' } : {}) } }, undefined, { timeout: this.timeoutMs });
    this.statusError(result); return parseJiraStatus(result, key);
  }
  private async readTransitions(client: Client, tools: Awaited<ReturnType<Client['listTools']>>['tools'], key: string) {
    const { keyArgument } = this.statusTool(tools, 'get_transitions');
    const result = await client.callTool({ name: 'get_transitions', arguments: { [keyArgument]: key } }, undefined, { timeout: this.timeoutMs });
    this.statusError(result); return parseJiraTransitions(result);
  }
  async statusWorkflow(issueKey: string, expected: JiraWritebackIdentity): Promise<JiraStatusWorkflow> {
    try {
      const key = JiraTicketId.parse(issueKey); const config = await this.statusConnection(expected);
      return await this.connected(config, async client => {
        const { tools } = await client.listTools({}, { timeout: this.timeoutMs });
        return { status: await this.readStatus(client, tools, key), transitions: await this.readTransitions(client, tools, key) };
      });
    } catch (error) {
      if (error instanceof JiraWritebackError) throw error;
      throw new JiraWritebackError('retryable', 'Unable to read Jira status and transitions. Check the default Agent configuration and retry.');
    }
  }
  async issueStatus(issueKey: string, expected: JiraWritebackIdentity): Promise<JiraIssueStatus> {
    try {
      const key = JiraTicketId.parse(issueKey); const config = await this.statusConnection(expected);
      return await this.connected(config, async client => { const { tools } = await client.listTools({}, { timeout: this.timeoutMs }); return this.readStatus(client, tools, key); });
    } catch (error) {
      if (error instanceof JiraWritebackError) throw error;
      throw new JiraWritebackError('retryable', 'Unable to read Jira status. Check the default Agent configuration and retry.');
    }
  }
  async transitionStatus(issueKey: string, destination: string, fromStatus: string, expected: JiraWritebackIdentity, beforeSend?: () => Promise<void>): Promise<JiraIssueStatus> {
    let sent = false; let definiteRejection = false;
    try {
      const key = JiraTicketId.parse(issueKey); const name = z.string().trim().min(1).max(200).parse(destination); const config = await this.statusConnection(expected);
      return await this.connected(config, async client => {
        const { tools } = await client.listTools({}, { timeout: this.timeoutMs });
        const current = await this.readStatus(client, tools, key);
        if (sameStatus(current.name, name)) return current;
        if (!sameStatus(current.name, fromStatus)) throw new JiraWritebackError('retryable', 'Jira status changed after preflight. Reload and retry to reevaluate the milestone.');
        const matches = (await this.readTransitions(client, tools, key)).filter(item => sameStatus(item.name, name));
        if (matches.length !== 1 || matches[0].requiresFields) throw new JiraWritebackError('blocked', matches[0]?.requiresFields ? 'Jira transition needs required fields. Complete it in Jira.' : 'Jira destination is unavailable or ambiguous. Refresh the workflow mapping.');
        const { keyArgument } = this.statusTool(tools, 'transition_issue', ['transition_id']);
        await beforeSend?.();
        sent = true;
        const result = await client.callTool({ name: 'transition_issue', arguments: { [keyArgument]: key, transition_id: matches[0].id } }, undefined, { timeout: this.timeoutMs });
        try { this.statusError(result, true); } catch (error) { definiteRejection = error instanceof JiraWritebackError && error.status !== 'uncertain'; throw error; }
        const actual = await this.readStatus(client, tools, key);
        if (!sameStatus(actual.name, name)) throw new JiraWritebackError('uncertain', 'Jira did not confirm the destination status. Check Jira; replay is disabled.');
        return actual;
      });
    } catch (error) {
      if (error instanceof JiraWritebackError) {
        // Once sent, readback failures cannot prove that the mutation failed.
        if (sent && !definiteRejection && error.status !== 'uncertain') throw new JiraWritebackError('uncertain', 'Jira transition was sent but its result could not be verified. Check Jira; replay is disabled.');
        throw error;
      }
      throw new JiraWritebackError(sent ? 'uncertain' : 'retryable', sent ? 'Jira transition may have been applied. Check Jira; replay is disabled.' : 'Unable to connect to Jira MCP. Check the configured Agent and retry.');
    }
  }
  async addApprovalComment(issueKey: string, comment: string, expected: JiraWritebackIdentity): Promise<{ commentId?: string }> {
    let sent = false;
    try {
      const key = JiraTicketId.parse(issueKey);
      const body = z.string().trim().min(1).max(30000).parse(comment);
      const { config, profileId } = await this.discovery();
      if (!config || JSON.stringify(this.writeIdentity(config, profileId)) !== JSON.stringify(expected)) {
        throw new JiraWritebackError('blocked', 'Jira connection or default Agent changed. Review the Jira comments binding.');
      }
      return await this.connected(this.connection(config), async client => {
        const keyArgument = await this.commentTool(client);
        sent = true;
        const result = await client.callTool({ name: 'add_comment', arguments: { [keyArgument]: key, comment: body } }, undefined, { timeout: this.timeoutMs });
        const text = toolText(result);
        if (result.isError) {
          // Status-like numbers in issue keys or echoed comments are not proof of failure.
          if (/^(?:AUTH_REQUIRED|HTTP\s+401)(?:\b|:)/i.test(text)) throw new JiraWritebackError('auth_required', 'The configured Jira MCP requires authentication. Update its credentials and retry.');
          if (/^HTTP\s+(?:400|403|404)(?:\b|:)/i.test(text)) throw new JiraWritebackError('blocked', 'Jira rejected the comment. Check the ticket and account permissions.');
          if (/^HTTP\s+429(?:\b|:)/i.test(text)) throw new JiraWritebackError('retryable', 'Jira rate limit reached. Wait before retrying.');
          throw new JiraWritebackError('uncertain', 'Jira comment result is unknown. Check Jira before taking further action.');
        }
        let data: Record<string, unknown> = {};
        try { data = (result.structuredContent ?? JSON.parse(text)) as Record<string, unknown>; } catch { /* supported text acknowledgement below */ }
        const id = data?.id ?? data?.commentId ?? (data?.comment as Record<string, unknown> | undefined)?.id;
        if (typeof id === 'string' && /^[0-9]+$/.test(id)) return { commentId: id };
        if (/successfully (?:added|created) (?:a )?comment|comment (?:added|created) successfully/i.test(text)) return {};
        throw new JiraWritebackError('uncertain', 'Jira returned an unsupported comment acknowledgement. Check Jira before taking further action.');
      });
    } catch (error) {
      if (error instanceof JiraWritebackError) throw error;
      throw new JiraWritebackError(sent ? 'uncertain' : 'retryable', sent ? 'Jira comment may have been written. Check Jira; automatic replay is disabled.' : 'Unable to connect to Jira MCP. Check the configured Agent and retry.');
    }
  }
  async issue(input: string, expectedProfileId?: string) {
    const parsed = JiraTicketId.safeParse(input);
    if (!parsed.success) throw new JiraImportError('Enter a Jira Ticket ID such as PROJECT-123.');
    const key = parsed.data;
    const config = await this.config(expectedProfileId);
    try {
      return await this.connected(this.connection(config), async client => {
        const tools = await client.listTools({}, { timeout: this.timeoutMs });
        const properties = tools.tools.find(tool => tool.name === 'get_issue')?.inputSchema.properties;
        const keyArgument = properties?.issue_key ? 'issue_key' : properties?.issueKey ? 'issueKey' : null;
        if (!keyArgument) throw new JiraImportError('The Jira MCP must provide get_issue with an issue_key or issueKey argument.');
        const result = await client.callTool({ name: 'get_issue', arguments: { [keyArgument]: key, ...(properties?.fields ? { fields: 'summary,description' } : {}) } }, undefined, { timeout: this.timeoutMs });
        const content = toolText(result);
        if (content.includes('AUTH_REQUIRED') && result.isError) throw signInRequired();
        if (result.isError) {
          if (/\b401\b/.test(content)) throw new JiraImportError('Jira authentication failed (401). Update the Jira MCP credentials and retry.');
          if (/\b403\b/.test(content)) throw new JiraImportError('Jira access denied (403). Check the account permissions.');
          if (/\b404\b/.test(content)) throw new JiraImportError('Jira ticket not found or not accessible (404). Check the Ticket ID and permissions.');
          if (/\b429\b/.test(content)) throw new JiraImportError('Jira rate limit reached (429). Wait before retrying, or enter the description manually.');
          throw new JiraImportError('Jira lookup failed. Check the MCP connection and credentials, or enter the description manually.');
        }
        const issue = normalizeIssue(result, content);
        if (issue.key !== key) throw new JiraImportError('Jira returned a different ticket. Import was cancelled.');
        const description = issue.description ?? '';
        if ((issue.summary + '\n\n' + description).length > 30000) throw new JiraImportError('Jira requirements exceed 30,000 characters. Enter the relevant requirements manually.');
        return { key: issue.key, summary: issue.summary, description };
      });
    } catch (error) {
      if (error instanceof JiraImportError) throw error;
      const message = (error as Error).message ?? '';
      if (message.includes('AUTH_REQUIRED')) throw signInRequired();
      if (/timed out|timeout/i.test(message)) throw new JiraImportError('Jira lookup timed out. Retry or enter the description manually.');
      throw new JiraImportError('Unable to connect to Jira MCP. Check its command and credentials, then retry.');
    }
  }
}
