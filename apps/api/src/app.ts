import Fastify from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';

import { randomUUID } from 'node:crypto';

import type { createDb } from './db/client.js';
import { ApiError, zodToApiError } from './http/errors.js';
import { registerRoutes } from './http/routes.js';
import { requireActor } from './http/auth.js';
import { incCounter } from './obs/metrics.js';

export async function buildApp(opts: {
  db: ReturnType<typeof createDb>['db'];
  corsOrigin: string[] | true;
  logPretty: boolean;
  rateLimitEnabled?: boolean;
}) {
  const app = Fastify({
    logger: opts.logPretty
      ? {
          transport: {
            target: 'pino-pretty',
            options: { colorize: true }
          }
        }
      : true,
    genReqId: () => randomUUID(),
    trustProxy: true
  });

  // Enable WebDAV/CalDAV methods (Fastify only supports a standard subset by default).
  // These must be registered before routes are added.
  app.addHttpMethod('PROPFIND', { hasBody: true });
  app.addHttpMethod('REPORT', { hasBody: true });

  await app.register(cors, {
    origin: opts.corsOrigin,
    credentials: true
  });

  // Register cookie plugin for HttpOnly cookie-based auth
  await app.register(cookie, {
    secret: process.env.COOKIE_SECRET || 'dev-secret-change-in-production'
  });

  // Rate limiting disabled at app level; auth routes have their own in-memory rate limiting.
  // Use nginx for global rate limiting if needed.

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Task OS API',
        description: 'Agent-first, cross-client task management system API. All write operations go through the ChangeSet/Policy/Approval pipeline.',
        version: '0.2.0',
        contact: {
          name: 'Task OS Support'
        },
        license: {
          name: 'MIT'
        }
      },
      tags: [
        { name: 'auth', description: 'Authentication and authorization' },
        { name: 'workspaces', description: 'Workspace management' },
        { name: 'tasks', description: 'Task CRUD and operations' },
        { name: 'lists', description: 'List/Project management' },
        { name: 'changesets', description: 'ChangeSet proposal and application' },
        { name: 'approvals', description: 'Approval workflow' },
        { name: 'reminders', description: 'Task reminders' },
        { name: 'timeblocks', description: 'Time blocking and scheduling' },
        { name: 'calendar', description: 'Calendar views and events' },
        { name: 'search', description: 'Search and vector similarity' },
        { name: 'sync', description: 'Offline sync protocol' },
        { name: 'webhooks', description: 'Webhook subscriptions and deliveries' },
        { name: 'workflows', description: 'Workflow automation' },
        { name: 'agent-runs', description: 'Agent execution tracking' },
        { name: 'audit', description: 'Audit logs and events' },
        { name: 'notifications', description: 'Push and email notifications' },
        { name: 'calDAV', description: 'CalDAV integration' },
        { name: 'import-export', description: 'Data import and export' }
      ],
      components: {
        securitySchemes: {
          bearer: {
            type: 'http',
            scheme: 'bearer',
            description: 'Bearer token authentication (PAT or OAuth token)'
          }
        },
        schemas: {
          Error: {
            type: 'object',
            properties: {
              code: { type: 'string', description: 'Error code' },
              message: { type: 'string', description: 'Error message' },
              details: { type: 'object', description: 'Additional error details' }
            },
            required: ['code', 'message']
          },
          Task: {
            type: 'object',
            properties: {
              id: { type: 'string', format: 'uuid' },
              workspaceId: { type: 'string', format: 'uuid' },
              listId: { type: 'string', format: 'uuid' },
              title: { type: 'string' },
              description: { type: 'string', nullable: true },
              status: { type: 'string', enum: ['todo', 'in_progress', 'completed', 'cancelled'] },
              priority: { type: 'string', enum: ['none', 'low', 'medium', 'high', 'urgent'] },
              tags: { type: 'array', items: { type: 'string' } },
              dueAt: { type: 'string', format: 'date-time', nullable: true },
              startAt: { type: 'string', format: 'date-time', nullable: true },
              estimatedMinutes: { type: 'integer', nullable: true },
              version: { type: 'integer' },
              createdAt: { type: 'string', format: 'date-time' },
              updatedAt: { type: 'string', format: 'date-time' },
              deletedAt: { type: 'string', format: 'date-time', nullable: true }
            }
          },
          ChangeSet: {
            type: 'object',
            properties: {
              id: { type: 'string', format: 'uuid' },
              workspaceId: { type: 'string', format: 'uuid' },
              actorType: { type: 'string', enum: ['human', 'agent', 'integration', 'system'] },
              actorId: { type: 'string', nullable: true },
              operations: { type: 'array', items: { type: 'object' } },
              computedDiff: { type: 'object', nullable: true },
              riskScore: { type: 'integer', nullable: true },
              policyDecision: { type: 'string', enum: ['ALLOW', 'DENY', 'REQUIRE_APPROVAL'] },
              status: { type: 'string', enum: ['proposed', 'requires_approval', 'approved', 'rejected', 'applied', 'failed'] }
            }
          },
          Approval: {
            type: 'object',
            properties: {
              id: { type: 'string', format: 'uuid' },
              changesetId: { type: 'string', format: 'uuid' },
              decision: { type: 'string', enum: ['pending', 'approved', 'rejected'] },
              reason: { type: 'string', nullable: true },
              slaBreached: { type: 'boolean' },
              escalatedAt: { type: 'string', format: 'date-time', nullable: true }
            }
          }
        }
      }
    }
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs'
  });

  app.decorate('db', opts.db);

  // CalDAV / iCalendar / WebDAV requests often use non-JSON content types.
  // Parse them as strings so route handlers can inspect raw payloads.
  app.addContentTypeParser(
    ['text/calendar', 'application/ics', 'text/plain', 'application/xml', 'text/xml', 'application/dav+xml'],
    { parseAs: 'string' },
    (_req, body: string, done) => done(null, body)
  );

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });

  app.addHook('onResponse', async (req, reply) => {
    try {
      const url = (req.routeOptions as any)?.url ?? req.url;
      incCounter('task_os_http_requests_total', {
        method: String(req.method),
        route: String(url),
        status: String(reply.statusCode)
      });
    } catch {
      // ignore
    }
  });

  // Best-effort actor parsing for consistent logs (handlers still enforce auth).
  app.addHook('preHandler', async (req) => {
    try {
      if (req.headers.authorization || (req.query as any)?.token) {
        await requireActor(opts.db, req, { allowQueryToken: true });
      }
    } catch {
      // Ignore: endpoints enforce auth via requireActor.
    }

    if (req.actor) {
      req.log = req.log.child({
        actor_type: req.actor.actorType,
        actor_id: req.actor.actorId,
        workspace_id: req.actor.workspaceId
      });
    }
  });

  app.setErrorHandler((err, req, reply) => {
    const requestId = req.id;

    if (err instanceof ApiError) {
      reply.status(err.statusCode).send({
        error: {
          code: err.code,
          message: err.message,
          details: err.details,
          request_id: requestId
        }
      });
      return;
    }

    if ((err as any)?.name === 'ZodError') {
      const apiErr = zodToApiError(err as any);
      reply.status(apiErr.statusCode).send({
        error: {
          code: apiErr.code,
          message: apiErr.message,
          details: apiErr.details,
          request_id: requestId
        }
      });
      return;
    }

    req.log.error({ err }, 'Unhandled error');
    reply.status(500).send({
      error: {
        code: 'INTERNAL',
        message: 'Internal error',
        request_id: requestId
      }
    });
  });

  await registerRoutes(app);
  return app;
}
