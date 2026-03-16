import type { createDb } from './db/client.js';
import type { Actor } from './http/auth.js';

declare module 'fastify' {
  interface FastifyInstance {
    db: ReturnType<typeof createDb>['db'];
  }

  interface FastifyRequest {
    actor?: Actor;
  }
}
