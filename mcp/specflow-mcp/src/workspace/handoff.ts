import type { WorkspaceApplication } from './application.js';

type Context = Pick<Awaited<ReturnType<WorkspaceApplication['context']>>, 'metadata' | 'target' | 'stageId' | 'phase' | 'revision'> & { language?: 'en' | 'zh-CN' };
type DocumentDirectories = { shared: string; dev?: string; e2e?: string };

/** Adapt the original /specflow IDE prompt to immutable, scoped workspace IDs. */
export function buildWorkspaceHandoff(context: Context, cwd: string, remoteId: string, directories: DocumentDirectories, repositoryName?: string): string {
  const { metadata, target } = context;
  const lines = [
    '/specflow ' + metadata.ticketId, '',
    'Ticket: ' + metadata.ticketId + ' — ' + metadata.title,
    'Spec ID: ' + metadata.specId,
    'Specification center: ' + remoteId,
    'Scope: ' + target.scope,
    ...(target.scope === 'dev' ? ['Repository: ' + (repositoryName ?? target.repoId), 'Repository ID: ' + target.repoId] : []),
    'Working directory: ' + cwd,
    'Current stage: ' + context.stageId.toUpperCase(),
    'Current phase: ' + context.phase,
    'Revision at preview: ' + context.revision, '',
    'Agent language at preview: ' + (context.language === 'zh-CN' ? 'Chinese' : 'English'),
    'Read the language from get_workspace_context for the current Start authority. Language is fixed for that run; global settings changes apply to the next Start. Keep existing drafts and comments unchanged. Publication is always English.',
    'The stage template is fixed at Start. Read templateSnapshot from get_workspace_context with the current authority; Workspace template edits apply to the next Start, not this run.',
    'Local document storage:',
    'Shared documents directory: ' + directories.shared,
    ...(directories.dev ? ['Dev documents directory: ' + directories.dev] : []),
    ...(directories.e2e ? ['E2E documents directory: ' + directories.e2e] : []),
    'Read approved documents from artifacts/ and local drafts and review feedback from localData/ within these directories. Dev implementation logs and reports are in impl-logs/ and reviews/.', '',
    'Continue this existing ticket through Specflow MCP; do not create another ticket.',
    'Read get_workspace_spec using the Spec ID above, then get_workspace_flow using that specId and scope' + (target.scope === 'dev' ? ' and the Repository ID as repoId.' : '; omit repoId for shared and e2e scopes.'),
    'Read the latest workflow state, review decisions, approved artifacts and task status before changing files. This preview may be outdated.',
    'Use the working directory above for this scope. Use Specflow tools for canonical workflow state; do not edit workflow.json directly.',
    'Previewing or copying this context does not start, pause or transfer execution ownership.',
    'Wait for Dashboard Start for this exact stage and phase before executing. Use only the current Start authority with get_workspace_context; never invent a runId.',
    'Do not edit files while another Dashboard Agent owns the execution. Existing approval must be read from the platform; do not infer it from this context.',
    context.phase === 'reports'
      ? 'The implementation reports await human review in Dashboard. Do not advance to TEST or implement another task until the required review is complete.'
      : context.phase === 'implementation'
        ? 'Implement only ready tasks from the approved plan. Use claim_workspace_task and record_workspace_implementation with the current authority and claimId.'
        : 'Produce only the current stage artifact' + (context.phase === 'plan' ? ' and its development subtasks; do not implement the plan before approval.' : '; do not start the next stage.') + ' Submit it with record_workspace_output using the current Start authority.',
    'Approvals and stage advancement stay in Dashboard.',
  ];
  return lines.join('\n');
}
