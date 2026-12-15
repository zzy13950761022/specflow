import type { AgentProfile } from '../core/agent-profile.js';
import { discoverAgentMcp, type McpConnection, type McpDiscoveryOptions } from './agent-mcp-config.js';
export type { McpConnection } from './agent-mcp-config.js';
export type JiraMcpConfiguration = McpConnection & { serverName: string; instanceUrl: string; authTool?: string };
export interface JiraConfigDiscovery { config?: JiraMcpConfiguration; missing: string[]; message?: string }
export type JiraDiscoveryOptions = McpDiscoveryOptions;
export async function discoverAgentJira(profile:AgentProfile,options:JiraDiscoveryOptions={}):Promise<JiraConfigDiscovery>{
  const env=options.env??process.env, serverName=(env.SPECFLOW_JIRA_MCP_SERVER??'').trim();
  if(!serverName)return {missing:[],message:'Set SPECFLOW_JIRA_MCP_SERVER and configure that Jira MCP in the active Agent.'};
  const result=await discoverAgentMcp(profile,[serverName],options);
  if(!result.connections)return {missing:result.missing,...(result.message?{message:result.message}:{})};
  const connection=result.connections[serverName],override=env.SPECFLOW_JIRA_BASE_URL,rawBase=override??connection.env?.JIRA_BASE_URL;
  if(!rawBase)return {missing:[],message:'Set JIRA_BASE_URL for the configured Jira MCP.'};
  try{
    const url=new URL(rawBase);
    if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)throw new Error();
    const instanceUrl=url.origin+url.pathname.replace(/\/+$/,'');
    const targetConnection=override===undefined?connection:{...connection,env:{...connection.env,JIRA_BASE_URL:instanceUrl}};
    const authTool=(env.SPECFLOW_JIRA_AUTH_TOOL??'').trim()||undefined;
    return {missing:[],config:{...targetConnection,serverName,instanceUrl,...(authTool?{authTool}:{})}};
  }catch{return {missing:[],message:'JIRA_BASE_URL must be an HTTPS Jira URL without credentials, query parameters, or fragments.'};}
}
