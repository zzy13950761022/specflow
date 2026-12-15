import { z } from 'zod';
import { JiraWritebackError } from './jira.js';
export type JiraMilestone = 'progress' | 'review' | 'done';
export type JiraStatusMapping = Partial<Record<JiraMilestone, string>>;
export interface JiraIssueStatus { id?: string; name: string; category?: string }
export interface JiraTransition { id: string; name: string; requiresFields: boolean }
export interface JiraStatusWorkflow { status: JiraIssueStatus; transitions: JiraTransition[] }
export const MILESTONE_RANK = { progress: 1, review: 2, done: 3 } as const;
const defaults: Record<JiraMilestone, string[]> = { progress: ['In Progress'], review: ['In Review', 'Ready for QA'], done: ['Done', 'Resolved'] };
const normalize = (name: string) => name.trim().toLowerCase().replace(/\s+/g, ' ');
export const sameStatus = (a: string, b: string) => normalize(a) === normalize(b);
function textOf(result: Record<string, unknown>): string {
  return Array.isArray(result.content) ? result.content.filter(item => item.type === 'text').map(item => item.text).join('\n') : '';
}
function dataOf(result: Record<string, unknown>): unknown {
  if (result.structuredContent) return result.structuredContent;
  try { return JSON.parse(textOf(result)); } catch { return undefined; }
}
export function parseJiraStatus(result: Record<string, unknown>, key: string): JiraIssueStatus {
  const data = dataOf(result) as { key?: unknown; fields?: { status?: unknown }; status?: unknown } | undefined;
  if (data) {
    if (data.key !== key) throw new JiraWritebackError('blocked', 'Jira returned a different ticket. Status synchronization was cancelled.');
    const parsed = z.object({ id: z.string().optional(), name: z.string().trim().min(1).max(200), statusCategory: z.object({ key: z.string() }).optional() }).safeParse(data.fields?.status ?? data.status);
    if (parsed.success) return { ...(parsed.data.id ? { id: parsed.data.id } : {}), name: parsed.data.name, ...(parsed.data.statusCategory ? { category: parsed.data.statusCategory.key } : {}) };
  } else {
    const match = /^([A-Z][A-Z0-9_]*-[1-9][0-9]*): [^\n]+\n- Type: [^\n]*\n- Status: ([^\n]+)\n/.exec(textOf(result));
    if (match && match[1] === key) return { name: z.string().trim().min(1).max(200).parse(match[2]) };
  }
  throw new JiraWritebackError('blocked', 'Jira returned an unsupported issue status response.');
}
export function parseJiraTransitions(result: Record<string, unknown>): JiraTransition[] {
  const parsed = z.object({ transitions: z.array(z.object({ id: z.string().regex(/^[0-9]+$/), to: z.object({ name: z.string().trim().min(1).max(200) }), fields: z.record(z.object({ required: z.boolean().optional() }).passthrough()).optional() })) }).safeParse(dataOf(result));
  if (!parsed.success) throw new JiraWritebackError('blocked', 'Jira returned unsupported transitions.');
  return parsed.data.transitions.map(item => ({ id: item.id, name: item.to.name, requiresFields: Object.values(item.fields ?? {}).some(field => field.required) }));
}
export function selectMilestoneDestination(milestone: JiraMilestone, transitions: JiraTransition[], mapping: JiraStatusMapping = {}): JiraTransition {
  const names = mapping[milestone] ? [mapping[milestone]!] : defaults[milestone];
  for (const name of names) {
    const matches = transitions.filter(item => sameStatus(item.name, name));
    if (matches.length > 1) throw new JiraWritebackError('blocked', 'Jira destination has ambiguous transitions. Complete this transition in Jira.');
    if (matches.length === 1) {
      if (matches[0].requiresFields) throw new JiraWritebackError('blocked', 'Jira transition needs required fields. Complete this transition in Jira.');
      return matches[0];
    }
  }
  throw new JiraWritebackError('blocked', 'No available Jira transition matches this milestone. Refresh transitions and set the workflow mapping, or transition the issue in Jira.');
}
export function statusRank(status: JiraIssueStatus, mapping: JiraStatusMapping = {}): number | undefined {
  if (status.category === 'done') return 3;
  for (const milestone of ['done', 'review', 'progress'] as const) {
    if ((mapping[milestone] && sameStatus(status.name, mapping[milestone]!)) || defaults[milestone].some(name => sameStatus(status.name, name))) return MILESTONE_RANK[milestone];
  }
  if (['Closed'].some(name => sameStatus(status.name, name))) return 3;
  if (['Ready For Review', 'In Acceptance', 'Ready To Release', 'In Releasing', 'Release Validation On Stage'].some(name => sameStatus(status.name, name))) return 2;
  if (status.category === 'new' || ['Open', 'To Do', 'Backlog', 'Ready for Development', 'Blocked'].some(name => sameStatus(status.name, name))) return 0;
  return undefined;
}
