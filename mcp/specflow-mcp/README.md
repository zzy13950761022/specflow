# Specflow MCP

This directory is a standalone Node.js package for the Specflow MCP server and review Dashboard. The personal repository's root application remains independent.

## Requirements

- Node.js 20 or newer
- npm

## Jira MCP configuration

Set these values in the environment used to launch Specflow:

- SPECFLOW_JIRA_MCP_SERVER: exact MCP server name in the active Agent config
- SPECFLOW_JIRA_BASE_URL: optional HTTPS base URL; if omitted, use JIRA_BASE_URL from that server's environment
- SPECFLOW_JIRA_AUTH_TOOL: optional no-argument tool to verify or refresh the configured Jira connection

The selected Agent must define the named local stdio MCP server. Specflow calls its declared Jira tools, including get_issue; writeback also requires add_comment, get_issue, get_transitions and transition_issue. Jira issue comments and status changes still require the existing explicit Dashboard actions and frozen connection checks. Keep credentials in the Agent MCP's environment or its credential manager.

## Documentation MCP configuration

Leave these variables unset to disable external documentation retrieval. When configured, the server must be present in the active Agent as a local stdio MCP connection:

- SPECFLOW_DOCUMENTS_MCP_SERVER: MCP server name
- SPECFLOW_DOCUMENTS_ALLOWED_ORIGINS: comma-separated HTTPS origins, for example https://docs.example.test
- SPECFLOW_DOCUMENTS_SEARCH_TOOL: optional tool name; defaults to search
- SPECFLOW_DOCUMENTS_READ_TOOL: optional tool name; defaults to read_document

The search tool accepts a JSON object with a query string and returns a results array. Each result has an id, title, HTTPS url and optional version. The read tool accepts an id and returns the matching id, title, url, optional version and original content.

Specflow checks each URL against the configured HTTPS origins, then compares the document ID, title and URL returned by the original read with the search result. It limits result and content sizes, stores the original content hash in the immutable snapshot, and renders citations from that snapshot. The footer reports searches, candidates and original reads, including when selection yields no citation.

## Build and verify

From this directory, run npm install, npm test, npx tsc --noEmit and npm run build. Run npm run test:e2e for the Dashboard browser workflow.
