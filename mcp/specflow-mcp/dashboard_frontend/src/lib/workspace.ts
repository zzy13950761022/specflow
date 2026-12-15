import type { WorkspaceApplication, FlowView } from '../../../src/workspace/application';
import type { FlowTarget } from '../../../src/workspace/models';
export type { FlowTarget, FlowView };
export type WorkspaceSpec = Awaited<ReturnType<WorkspaceApplication['listSpecs']>>[number];
export const flowUrl = (target: FlowTarget) => '/api/workspace/specs/' + encodeURIComponent(target.specId) + '/' + (target.scope === 'dev' ? 'dev/' + encodeURIComponent(target.repoId) : target.scope);
export function canStart(view: FlowView) {
  return view.runnerAvailable && !view.missing && !view.conflict && !view.sharedStale && !view.pendingApprovals.length
    && ['ready', 'failed', 'interrupted'].includes(view.execution.status)
    && (view.target.scope !== 'dev' || !!view.mapping?.valid);
}
export function filterSpecs(specs: WorkspaceSpec[], search: string, status: string, sort: string) {
  const query = search.trim().toLowerCase();
  return specs.filter(row => (!query || (row.metadata.ticketId + ' ' + row.metadata.title).toLowerCase().includes(query))
    && (status === 'all' || (status === 'completed' ? row.shared.completed : status === 'failed' ? row.shared.execution.status === 'failed' || row.shared.pendingApprovals?.some(intent => intent.status === 'failed') : row.shared.execution.status === status)))
    .sort((a, b) => sort === 'title' ? a.metadata.title.localeCompare(b.metadata.title) : sort === 'ticket' ? a.metadata.ticketId.localeCompare(b.metadata.ticketId) : sort === 'created' ? b.metadata.createdAt.localeCompare(a.metadata.createdAt) : b.metadata.updatedAt.localeCompare(a.metadata.updatedAt));
}
