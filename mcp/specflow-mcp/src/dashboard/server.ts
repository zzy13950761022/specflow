import Fastify, { type FastifyInstance } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { existsSync } from 'fs';
import { AppCore } from '../core/app-core.js';
import { StageIdSchema, WorkflowOptionsSchema, SubtaskInputSchema } from '../core/schemas.js';
import { z } from 'zod';
import { registerWorkflowRoutes } from './workflow-routes.js';
import { logger } from '../core/logger.js';
import { pickFolder } from './folder-picker.js';
import type { WebSocket } from 'ws';
import { registerAgentRoutes } from './agent-routes.js';
import { registerJiraRoutes } from './jira-routes.js';
import { JiraIntegration } from '../integrations/jira.js';
import { registerWorkspaceRoutes } from './workspace-routes.js';

/**
 * The dashboard HTTP+WS server. The human lives here: they Approve/Reject
 * gates. Binds 127.0.0.1 only. NEVER writes to stdout (Invariant #1) — Fastify
 * is configured with logging off and we use the stderr logger.
 *
 * Isolation (risk: an HTTP crash must not kill the MCP loop): callers wrap
 * start() in try/catch; route handlers never throw into the process.
 */
export interface DashboardOptions {
  port?: number;
  host?: string;
  runnerEnabled?: boolean;
}

export async function buildDashboard(app: AppCore, options: DashboardOptions = {}): Promise<FastifyInstance> {
  const fastify = Fastify({ logger: false });
  const runnerEnabled = options.runnerEnabled ?? false;
  app.workspace.setRunnerEnabled(runnerEnabled);
  registerWorkspaceRoutes(fastify, app);
  registerAgentRoutes(fastify, app);
  registerJiraRoutes(fastify, new JiraIntegration(app.agentSettings));
  fastify.addHook('onReady', async () => { await app.workspace.jiraComments.recover(); app.workspace.jiraComments.start(); await app.workspace.jiraMilestones.recover(); app.workspace.jiraMilestones.start(); });
  fastify.addHook('onClose', async () => { await app.workspace.jiraComments.stop(); await app.workspace.jiraMilestones.stop(); });
  registerWorkflowRoutes(fastify, app, runnerEnabled);
  fastify.get('/api/automation', async () => ({ available: runnerEnabled }));
  await fastify.register(fastifyWebsocket);

  const sockets = new Set<WebSocket>();

  // Fan EventBus mutations out to every connected browser (Invariant #2).
  app.events.subscribe((event) => {
    const frame = JSON.stringify(event);
    for (const ws of sockets) {
      try {
        ws.send(frame);
      } catch {
        /* a dead socket is cleaned up on close */
      }
    }
  });

  fastify.get('/ws', { websocket: true }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  fastify.get('/api/health', async () => ({ ok: true }));

  /* ---- repos ---- */
  fastify.get('/api/repos', async () => app.listRepos());

  // Open a native OS folder picker (runs in this Node process) and, if the
  // user picks a folder, register it. The browser can't read real paths, so
  // selection must happen server-side.
  fastify.post('/api/repos/pick', async (_req, reply) => {
    try {
      const path = await pickFolder();
      if (!path) return reply.code(204).send();
      return await app.addRepo(path);
    } catch (e) {
      return reply.code(400).send({ error: String((e as Error).message) });
    }
  });

  fastify.post<{ Body: { path?: string } }>('/api/repos', async (req, reply) => {
    const path = req.body?.path;
    if (!path) return reply.code(400).send({ error: 'path is required' });
    try {
      return await app.addRepo(path);
    } catch (e) {
      return reply.code(400).send({ error: String((e as Error).message) });
    }
  });

  fastify.delete<{ Params: { id: string } }>('/api/repos/:id', async (req, reply) => {
    const removed = await app.removeRepo(req.params.id);
    if (!removed) return reply.code(404).send({ error: 'repo not found' });
    return { removed: true };
  });

  /* ---- specs ---- */
  fastify.get<{ Params: { repoId: string } }>('/api/repos/:repoId/specs', async (req, reply) => {
    try {
      return await app.listSpecs(req.params.repoId);
    } catch (e) {
      return reply.code(404).send({ error: String((e as Error).message) });
    }
  });

  fastify.get<{ Params: { repoId: string; ticketId: string } }>(
    '/api/repos/:repoId/specs/:ticketId',
    async (req, reply) => {
      const spec = await app.getSpec(req.params.repoId, req.params.ticketId).catch(() => null);
      if (!spec) return reply.code(404).send({ error: 'spec not found' });
      return spec;
    }
  );

  // Return a stage's AI-generated artifact content so a reviewer can read it
  // before approving/rejecting. Mirrors spec-workflow-mcp's approach of storing
  // a path and fetching content separately.
  fastify.get<{
    Params: { repoId: string; ticketId: string };
    Querystring: { stageId?: string };
  }>('/api/repos/:repoId/specs/:ticketId/artifact', async (req, reply) => {
    const stage = StageIdSchema.safeParse(req.query.stageId);
    if (!stage.success) return reply.code(400).send({ error: 'valid stageId required' });
    try {
      return await app.getArtifactReview(req.params.repoId, req.params.ticketId, stage.data);
    } catch (e) {
      return reply.code(404).send({ error: String((e as Error).message) });
    }
  });

  fastify.post<{ Params: { repoId: string }; Body: unknown }>(
    '/api/repos/:repoId/specs',
    async (req, reply) => {
      const input = WorkflowOptionsSchema.extend({ ticketId: z.string().min(1), title: z.string().min(1) }).safeParse(req.body);
      if (!input.success) return reply.code(400).send({ error: input.error.message });
      const { ticketId, title, ...options } = input.data;
      if (options.autoRun && !runnerEnabled) return reply.code(400).send({ error: 'The Dashboard Agent runner is disabled. Restart without --no-runner.' });
      try {
        if (options.autoRun) options.agentProfileId = (await app.agentSettings.resolve(options.agentProfileId)).id;
        return await app.createSpec(req.params.repoId, ticketId, title, options);
      } catch (e) {
        return reply.code(400).send({ error: String((e as Error).message) });
      }
    }
  );

  /* ---- templates (Phase 2) ---- */
  fastify.get<{ Params: { repoId: string } }>(
    '/api/repos/:repoId/templates',
    async (req, reply) => {
      try {
        return await app.listTemplates(req.params.repoId);
      } catch (e) {
        return reply.code(404).send({ error: String((e as Error).message) });
      }
    }
  );

  fastify.post<{ Params: { repoId: string; stageId: string } }>(
    '/api/repos/:repoId/templates/:stageId/curate',
    async (req, reply) => {
      const stage = StageIdSchema.safeParse(req.params.stageId);
      if (!stage.success) return reply.code(400).send({ error: 'valid stageId required' });
      try {
        await app.markTemplateCurated(req.params.repoId, stage.data);
        return { ok: true };
      } catch (e) {
        return reply.code(400).send({ error: String((e as Error).message) });
      }
    }
  );

  /* ---- gates: the human actions ---- */
  fastify.post<{
    Params: { repoId: string; ticketId: string };
    Body: { stageId?: string; expectedRevision?: number };
  }>('/api/repos/:repoId/specs/:ticketId/approve', async (req, reply) => {
    const stage = StageIdSchema.safeParse(req.body?.stageId);
    if (!stage.success) return reply.code(400).send({ error: 'valid stageId required' });
    try {
      const revision = z.number().int().min(0).safeParse(req.body?.expectedRevision);
      if (!revision.success) return reply.code(400).send({ error: 'expectedRevision is required; refresh the artifact before approving.' });
      return await app.approve(req.params.repoId, req.params.ticketId, stage.data, revision.data);
    } catch (e) {
      return reply.code(400).send({ error: String((e as Error).message) });
    }
  });

  fastify.post<{
    Params: { repoId: string; ticketId: string };
    Body: { stageId?: string; comment?: string; expectedRevision?: number };
  }>('/api/repos/:repoId/specs/:ticketId/reject', async (req, reply) => {
    const stage = StageIdSchema.safeParse(req.body?.stageId);
    if (!stage.success) return reply.code(400).send({ error: 'valid stageId required' });
    try {
      const revision = z.number().int().min(0).safeParse(req.body?.expectedRevision);
      if (!revision.success) return reply.code(400).send({ error: 'expectedRevision is required.' });
      return await app.reject(
        req.params.repoId,
        req.params.ticketId,
        stage.data,
        req.body?.comment ?? '',
        revision.data
      );
    } catch (e) {
      return reply.code(400).send({ error: String((e as Error).message) });
    }
  });

  fastify.post<{
    Params: { repoId: string; ticketId: string };
    Body: { stageId?: string; comment?: string; expectedRevision?: number };
  }>('/api/repos/:repoId/specs/:ticketId/needs-revision', async (req, reply) => {
    const stage = StageIdSchema.safeParse(req.body?.stageId);
    if (!stage.success) return reply.code(400).send({ error: 'valid stageId required' });
    try {
      const revision = z.number().int().min(0).safeParse(req.body?.expectedRevision);
      if (!revision.success) return reply.code(400).send({ error: 'expectedRevision is required.' });
      return await app.requestRevision(
        req.params.repoId,
        req.params.ticketId,
        stage.data,
        req.body?.comment ?? '',
        revision.data
      );
    } catch (e) {
      return reply.code(400).send({ error: String((e as Error).message) });
    }
  });

  /* ---- develop subtasks (Phase 3) ---- */
  fastify.put<{
    Params: { repoId: string; ticketId: string };
    Body: {
      subtasks?: Array<{ description: string; prompt?: string; requirementRef?: string }>;
    };
  }>(
    '/api/repos/:repoId/specs/:ticketId/develop/subtasks',
    async (req, reply) => {
      const { subtasks } = req.body ?? {};
      if (!Array.isArray(subtasks)) {
        return reply.code(400).send({ error: 'subtasks array is required' });
      }
      try {
        const parsed = z.array(SubtaskInputSchema).safeParse(subtasks);
        if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
        return await app.setDevelopSubtasks(req.params.repoId, req.params.ticketId, parsed.data);
      } catch (e) {
        return reply.code(400).send({ error: String((e as Error).message) });
      }
    }
  );

  fastify.patch<{ Params: { repoId: string; ticketId: string; subtaskId: string } }>(
    '/api/repos/:repoId/specs/:ticketId/develop/subtasks/:subtaskId/toggle',
    async (req, reply) => {
      try {
        return await app.toggleSubtask(
          req.params.repoId,
          req.params.ticketId,
          req.params.subtaskId
        );
      } catch (e) {
        return reply.code(400).send({ error: String((e as Error).message) });
      }
    }
  );

  // Serve the built SPA when present (production). The dashboard dist is copied
  // next to the compiled backend; in dev the Vite server proxies instead.
  const spaDir = join(dirname(fileURLToPath(import.meta.url)), 'public');
  if (existsSync(spaDir)) {
    await fastify.register(fastifyStatic, { root: spaDir });
    fastify.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api') || req.url.startsWith('/ws')) {
        return reply.code(404).send({ error: 'not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  return fastify;
}

export async function startDashboard(
  app: AppCore,
  options: DashboardOptions = {}
): Promise<{ fastify: FastifyInstance; url: string }> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 4123;
  const fastify = await buildDashboard(app, options);
  await fastify.listen({ host, port });
  const url = `http://${host}:${port}`;
  logger.info(`Dashboard listening at ${url}`);
  return { fastify, url };
}
