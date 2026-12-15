import type { WorkspaceApplication, FlowDecision, ReportDecision } from '../../src/workspace/application';
import { flowUrl, type FlowTarget, type FlowView } from './lib/workspace';
import type { StageId } from './types';
import type { TemplatePublication } from '../../src/workspace/template-schema';
import type { JiraMilestonesState, DeliveryAcceptanceInput } from '../../src/workspace/jira-milestones';
import type { JiraStatusWorkflow, JiraStatusMapping } from '../../src/integrations/jira-status';
import type { JiraStatusView } from '../../src/workspace/jira-status-view';
import type { JiraSpecMatch } from '../../src/workspace/jira-spec-conflict';

export class WorkspaceRequestError extends Error {
  constructor(message: string, readonly status: number, readonly requestId?: string, readonly publication?: TemplatePublication, readonly code?: string, readonly existingSpecs?: JiraSpecMatch[]) { super(message); }
}
async function request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = body === undefined ? {} : { 'content-type': 'application/json' };
  const response = await fetch(path, { method, headers, signal, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const result = await response.json();
  if (!response.ok) throw new WorkspaceRequestError(result.error ?? response.statusText, response.status, result.requestId, result.publication, result.code, result.existingSpecs);
  return result;
}
const base = '/api/workspace';
const milestoneUrl = (specId: string) => base + '/specs/' + encodeURIComponent(specId) + '/jira-milestones';
export const workspaceApi = {
  runner: (signal?: AbortSignal) => request<{ available: boolean }>(base + '/runner', 'GET', undefined, signal),
  centers: (signal?: AbortSignal) => request<Awaited<ReturnType<WorkspaceApplication['listCenters']>>>(base + '/centers', 'GET', undefined, signal),
  repositories: (signal?: AbortSignal) => request<Awaited<ReturnType<WorkspaceApplication['repositories']>>>(base + '/repositories', 'GET', undefined, signal),
  list: (signal?: AbortSignal) => request<Awaited<ReturnType<WorkspaceApplication['listSpecs']>>>(base + '/specs', 'GET', undefined, signal),
  jiraSpecs: (ticketId: string, signal?: AbortSignal) => request<Awaited<ReturnType<WorkspaceApplication['findJiraSpecs']>>>(base + '/jira-specs?ticketId=' + encodeURIComponent(ticketId), 'GET', undefined, signal),
  spec: (id: string, signal?: AbortSignal) => request<Awaited<ReturnType<WorkspaceApplication['getSpec']>>>(base + '/specs/' + encodeURIComponent(id), 'GET', undefined, signal),
  create: (input: Parameters<WorkspaceApplication['createSpec']>[0]) => request<Awaited<ReturnType<WorkspaceApplication['createSpec']>>>(base + '/specs', 'POST', input),
  addCenter: (input: Parameters<WorkspaceApplication['addCenter']>[0]) => request(base + '/centers', 'POST', input),
  removeCenter: (id: string) => request<Awaited<ReturnType<WorkspaceApplication['removeCenter']>>>(base + '/centers/' + encodeURIComponent(id), 'DELETE'),
  visibility: (id: string, showSpecs: boolean) => request(base + '/centers/' + encodeURIComponent(id), 'PATCH', { showSpecs }),
  sync: (id: string) => request<Awaited<ReturnType<WorkspaceApplication['sync']>>>(base + '/centers/' + encodeURIComponent(id) + '/sync', 'POST'),
  syncWorkspaceSpecs: (id: string) => request<Awaited<ReturnType<WorkspaceApplication['syncSpecWorkspace']>>>(base + '/centers/' + encodeURIComponent(id) + '/sync-specs', 'POST'),
  syncSpecs: (signal?: AbortSignal) => request<Awaited<ReturnType<WorkspaceApplication['syncSpecWorkspaces']>>>(base + '/centers/sync-specs', 'POST', undefined, signal),
  repositoryPresets: (id: string, signal?: AbortSignal) => request<Awaited<ReturnType<WorkspaceApplication['repositoryPresets']>>>(base + '/centers/' + encodeURIComponent(id) + '/repositories', 'GET', undefined, signal),
  addRepositoryPreset: (id: string, input: Parameters<WorkspaceApplication['addRepositoryPreset']>[1]) => request<Awaited<ReturnType<WorkspaceApplication['addRepositoryPreset']>>>(base + '/centers/' + encodeURIComponent(id) + '/repositories', 'POST', input),
  retryRepositoryInitialization: (id: string, repoId: string) => request<Awaited<ReturnType<WorkspaceApplication['retryRepositoryInitialization']>>>(base + '/centers/' + encodeURIComponent(id) + '/repositories/' + encodeURIComponent(repoId) + '/retry', 'POST'),
  removeRepositoryPreset: (id: string, input: Parameters<WorkspaceApplication['removeRepositoryPreset']>[1]) => request<Awaited<ReturnType<WorkspaceApplication['removeRepositoryPreset']>>>(base + '/centers/' + encodeURIComponent(id) + '/repositories/' + encodeURIComponent(input.repoId) + '/remove', 'POST', { expectedBlob: input.expectedBlob, requestId: input.requestId }),
  templates: (id: string, signal?: AbortSignal) => request<Awaited<ReturnType<WorkspaceApplication['templates']>>>(base + '/centers/' + encodeURIComponent(id) + '/templates', 'GET', undefined, signal),
  saveTemplate: (id: string, stage: StageId, input: Parameters<WorkspaceApplication['saveTemplate']>[2]) => request<Awaited<ReturnType<WorkspaceApplication['saveTemplate']>>>(base + '/centers/' + encodeURIComponent(id) + '/templates/' + stage, 'PUT', input),
  resetTemplate: (id: string, stage: StageId, input: Parameters<WorkspaceApplication['resetTemplate']>[2]) => request<Awaited<ReturnType<WorkspaceApplication['resetTemplate']>>>(base + '/centers/' + encodeURIComponent(id) + '/templates/' + stage + '/reset', 'POST', input),
  retryTemplate: (id: string, stage: StageId, requestId: string) => request<Awaited<ReturnType<WorkspaceApplication['retryTemplate']>>>(base + '/centers/' + encodeURIComponent(id) + '/templates/' + stage + '/retry', 'POST', { requestId }),
  map: (id: string, path: string) => request(base + '/repositories/' + encodeURIComponent(id) + '/mapping', 'PUT', { path }),
  pickDirectory: () => request<{ path: string | null }>(base + '/directories/pick', 'POST'),
  flow: (target: FlowTarget, signal?: AbortSignal) => request<FlowView>(flowUrl(target), 'GET', undefined, signal),
  ensureE2e: (specId: string) => request<FlowView>(flowUrl({ specId, scope: 'e2e' }), 'POST'),
  jiraStatus: (specId: string, refresh = false, signal?: AbortSignal) => request<JiraStatusView>(base + '/specs/' + encodeURIComponent(specId) + '/jira-status' + (refresh ? '?refresh=true' : ''), 'GET', undefined, signal),
  jiraMilestones: (specId: string, signal?: AbortSignal) => request<JiraMilestonesState>(milestoneUrl(specId), 'GET', undefined, signal),
  refreshJiraMilestones: (specId: string) => request<JiraMilestonesState>(milestoneUrl(specId) + '/refresh', 'POST', {}),
  jiraWorkflow: (specId: string) => request<JiraStatusWorkflow>(milestoneUrl(specId) + '/workflow'),
  mapJiraMilestones: (specId: string, mapping: JiraStatusMapping) => request<JiraMilestonesState>(milestoneUrl(specId) + '/mapping', 'PUT', mapping),
  acceptDelivery: (specId: string, input: DeliveryAcceptanceInput) => request<JiraMilestonesState>(milestoneUrl(specId) + '/accept', 'POST', input),
  retryJiraMilestone: (specId: string, jobId: string) => request<JiraMilestonesState>(milestoneUrl(specId) + '/retry', 'POST', { jobId }),
  retryJiraComment: (target: FlowTarget, jobId: string) => request(flowUrl(target) + '/jira-comments/retry', 'POST', { jobId }),
  recoverJiraComments: (target: FlowTarget) => request(flowUrl(target) + '/jira-comments/recover', 'POST', {}),
  ensureDev: (specId: string, repoId: string) => request<FlowView>(flowUrl({ specId, scope: 'dev', repoId }), 'POST'),
  artifact: (target: FlowTarget, stage: StageId, signal?: AbortSignal, language?: 'en' | 'zh-CN') => request<Awaited<ReturnType<WorkspaceApplication['artifact']>>>(flowUrl(target) + '/artifact?stageId=' + stage + (language ? '&language=' + language : ''), 'GET', undefined, signal),
  action: (target: FlowTarget, action: string, decision: FlowDecision) => request<FlowView>(flowUrl(target) + '/' + action, 'POST', decision),
  pause: (target: FlowTarget, decision: FlowDecision & { expectedRunId: string }) => request<FlowView>(flowUrl(target) + '/pause', 'POST', decision),
  retry: (target: FlowTarget, eventId: string) => request<FlowView>(flowUrl(target) + '/retry-approval', 'POST', { eventId }),
  reports: (target: FlowTarget, signal?: AbortSignal, language?: 'en' | 'zh-CN') => request<Awaited<ReturnType<WorkspaceApplication['reports']>>>(flowUrl(target) + '/reports' + (language ? '?language=' + language : ''), 'GET', undefined, signal),
  review: (target: FlowTarget, task: string, decision: ReportDecision) => request<FlowView>(flowUrl(target) + '/reports/' + encodeURIComponent(task) + '/review', 'POST', decision),
  reviewAll: (target: FlowTarget, body: unknown) => request<FlowView>(flowUrl(target) + '/reports/review-all', 'POST', body),
  history: (target: FlowTarget) => request<Awaited<ReturnType<WorkspaceApplication['history']>>>(flowUrl(target) + '/history'),
  historyArtifact: (target: FlowTarget, commit: string, path: string) => request<Awaited<ReturnType<WorkspaceApplication['history']>>>(flowUrl(target) + '/history?' + new URLSearchParams({ commit, path })),
  handoff: (target: FlowTarget, signal?: AbortSignal) => request<Awaited<ReturnType<WorkspaceApplication['handoff']>>>(flowUrl(target) + '/handoff', 'GET', undefined, signal),
};
