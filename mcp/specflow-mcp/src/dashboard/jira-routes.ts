import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { JiraImportError, JiraIntegration, JiraTicketId } from '../integrations/jira.js';

export function registerJiraRoutes(server: FastifyInstance, jira = new JiraIntegration()) {
  const profileId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/).optional();
  server.post('/api/integrations/jira/authenticate', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const input = z.object({ profileId }).strict().safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Authentication accepts only the default Agent profile ID.' });
    try { return await (input.data.profileId ? jira.authenticate(input.data.profileId) : jira.authenticate()); }
    catch (error) { return reply.code(502).send({ error: (error as Error).message }); }
  });
  server.get('/api/integrations/jira', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    try { return await jira.status(); }
    catch (error) { return reply.code(503).send({ error: (error as Error).message }); }
  });
  server.post('/api/integrations/jira/issue', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const input = z.object({ ticketId: JiraTicketId, profileId }).strict().safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Enter a Jira Ticket ID such as PROJECT-123.' });
    try { return await (input.data.profileId ? jira.issue(input.data.ticketId, input.data.profileId) : jira.issue(input.data.ticketId)); }
    catch (error) { return reply.code(502).send({ error: (error as Error).message, ...(error instanceof JiraImportError && error.code ? { code: error.code } : {}) }); }
  });
}
