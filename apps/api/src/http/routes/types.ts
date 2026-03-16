import type { FastifyInstance } from 'fastify';
import type { createDb } from '../../db/client.js';

export type AppContext = {
  db: ReturnType<typeof createDb>['db'];
  s3: ReturnType<typeof import('../../storage/s3.js').createS3Client> | null;
  s3Cfg: ReturnType<typeof import('../../storage/s3.js').loadS3ConfigFromEnv> | null;
};

export type RouteModule = (app: FastifyInstance, ctx: AppContext) => void | Promise<void>;

// Re-export commonly used items
export { z } from 'zod';
export { and, desc, eq, gte, gt, ilike, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
export { randomUUID, createHmac } from 'node:crypto';
export { DateTime } from 'luxon';
