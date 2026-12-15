import type { SpecCenterService } from './centers.js';
import { JiraTicketId, JiraWritebackError, type JiraWritebackIdentity, type JiraWriteFailure } from '../integrations/jira.js';
import type { JiraIssueStatus } from '../integrations/jira-status.js';
export interface JiraStatusClient { writebackIdentity(): Promise<JiraWritebackIdentity>; issueStatus(key: string, expected: JiraWritebackIdentity): Promise<JiraIssueStatus> }
export interface JiraStatusView { issueKey: string | null; issueUrl?: string; profileId?: string; status: JiraIssueStatus | null; checkedAt?: string; failure?: JiraWriteFailure; error?: string }
interface CachedRead { pending: boolean; expiresAt: number; promise: Promise<JiraStatusView> }
/** Read-only view of the remote issue. Approval/outbox state never supplies the displayed status. */
export class WorkspaceJiraStatus {
  private cache = new Map<string, CachedRead>();
  constructor(private readonly centers: SpecCenterService, private readonly client: Pick<JiraStatusClient, 'writebackIdentity'> & Partial<JiraStatusClient>, private readonly ttlMs = 25_000) {}
  invalidate() { this.cache.clear(); }
  async state(specId: string, refresh = false): Promise<JiraStatusView> {
    const { metadata } = await this.centers.findSpec(specId); const parsed = JiraTicketId.safeParse(metadata.ticketId);
    if (!parsed.success) return { issueKey: null, status: null };
    const issueKey = parsed.data; let identity: JiraWritebackIdentity;
    try { identity = await this.client.writebackIdentity(); }
    catch { return { issueKey, status: null, failure: 'blocked', error: 'Configure Jira in the default Agent to display its current status.' }; }
    const base = { issueKey, issueUrl: identity.instanceId + '/browse/' + encodeURIComponent(issueKey), profileId: identity.profileId };
    const key = JSON.stringify([issueKey, identity]); const existing = this.cache.get(key);
    if (existing && (existing.pending || !refresh && existing.expiresAt > Date.now())) return existing.promise;
    const entry: CachedRead = { pending: true, expiresAt: Infinity, promise: Promise.resolve({ ...base, status: null }) };
    entry.promise = (async (): Promise<JiraStatusView> => {
      try {
        if (!this.client.issueStatus) throw new JiraWritebackError('blocked', 'The configured Jira client cannot read issue status.');
        return { ...base, status: await this.client.issueStatus(issueKey, identity), checkedAt: new Date().toISOString() };
      } catch (error) {
        return { ...base, status: null, failure: error instanceof JiraWritebackError ? error.status : 'retryable', error: error instanceof JiraWritebackError ? error.message : 'Unable to refresh Jira status. Retry the lookup.' };
      } finally { entry.pending = false; entry.expiresAt = Date.now() + this.ttlMs; }
    })();
    if (this.cache.size >= 64) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(key, entry); return entry.promise;
  }
}
