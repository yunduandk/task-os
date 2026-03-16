import type { FastifyInstance } from 'fastify';

export function registerSystemRoutes(app: FastifyInstance) {
  app.get('/health', async () => ({ ok: true }));
  app.get('/openapi.json', async () => app.swagger());
}
