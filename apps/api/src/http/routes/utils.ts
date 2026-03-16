import type { FastifyRequest } from 'fastify';
import type { AppContext } from './types.js';
import { z } from './types.js';
import { requireActor, requireScope, requireWorkspaceRoleAtLeast, sha256Hex } from '../auth.js';
import { ApiError } from '../errors.js';
import { authTokens, users, workspaces, workspaceMembers, agentPrincipals, lists, emailVerificationCodes } from '../../db/schema.js';
import { and, eq } from 'drizzle-orm';
import { snapshotMetrics } from '../../obs/metrics.js';

export function isLoopbackIp(ip: string | undefined | null) {
  if (!ip) return false;
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

export function devBootstrapEnabled(req: FastifyRequest) {
  // Dev helper: only allow from localhost/loopback to prevent accidental exposure.
  if (!isLoopbackIp(req.ip)) return false;

  // If explicitly enabled, allow. Otherwise, allow only when DATABASE_URL points to localhost.
  if (process.env.TASK_OS_DEV_BOOTSTRAP === '1') return true;
  const dbUrl = process.env.DATABASE_URL ?? '';
  return dbUrl.includes('localhost') || dbUrl.includes('127.0.0.1');
}

// Export these for use in route modules
export { z, requireActor, requireScope, requireWorkspaceRoleAtLeast, sha256Hex, ApiError, snapshotMetrics };
export { authTokens, users, workspaces, workspaceMembers, agentPrincipals, lists, emailVerificationCodes };
