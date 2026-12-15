export interface JiraSpecMatch {
  specId: string;
  remoteId: string;
  title: string;
}

export class JiraSpecConflictError extends Error {
  readonly statusCode = 409;
  readonly code = 'JIRA_SPEC_ALREADY_EXISTS';
  constructor(readonly ticketId: string, readonly existingSpecs: JiraSpecMatch[]) {
    super('Jira ' + ticketId + ' already has ' + existingSpecs.length + ' specification(s). Open the existing specification instead of creating another.');
  }
}
