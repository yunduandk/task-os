import type { FastifyInstance } from 'fastify';
import type { AppContext } from './types.js';
import { registerAuthRoutes } from './auth.js';
import { loadS3ConfigFromEnv, createS3Client } from '../../storage/s3.js';

// Re-export registerRoutes for backward compatibility
export { registerRoutes } from '../routes.js';

// Export types
export * from './types.js';

// Route modules
const routeModules = [
  registerAuthRoutes,
  // More modules will be added as we split them
];

export async function registerRoutesModular(app: FastifyInstance) {
  const s3Cfg = loadS3ConfigFromEnv();
  const s3 = s3Cfg ? createS3Client(s3Cfg) : null;

  const ctx: AppContext = {
    db: app.db,
    s3,
    s3Cfg
  };

  for (const module of routeModules) {
    await module(app, ctx);
  }
}
