import { and, eq } from 'drizzle-orm';
import crypto from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { createDb } from '../db/client.js';
import { ApiError } from './errors.js';
import { authTokens, workspaceMembers, workspaces } from '../db/schema.js';

export type Actor = {
  workspaceId: string;
  actorType: 'human' | 'agent' | 'integration' | 'system';
  actorId: string;
  scopes: string[];
  // Only for human/integration actors, derived from workspace membership.
  role?: 'boss' | 'employee';
};

export function sha256Hex(input: string) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function roleRank(role: Actor['role'] | null | undefined) {
  if (role === 'employee') return 1;
  if (role === 'boss') return 2;
  return -1;
}

export async function requireActor(
  db: ReturnType<typeof createDb>['db'],
  req: FastifyRequest,
  opts?: { allowQueryToken?: boolean }
): Promise<Actor> {
  if ((req as any).actor) return (req as any).actor as Actor;

  const auth = req.headers.authorization;
  const bearer =
    auth && auth.toLowerCase().startsWith('bearer ') ? auth.slice('bearer '.length).trim() : null;

  // CalDAV clients commonly use Basic auth; treat the password (or username if password is empty) as a token.
  // This keeps all auth mapped to the same token table and actor model.
  const basic =
    auth && auth.toLowerCase().startsWith('basic ') ? auth.slice('basic '.length).trim() : null;
  let basicToken: string | null = null;
  if (basic) {
    try {
      const raw = Buffer.from(basic, 'base64').toString('utf8');
      const idx = raw.indexOf(':');
      const user = idx >= 0 ? raw.slice(0, idx) : raw;
      const pass = idx >= 0 ? raw.slice(idx + 1) : '';
      basicToken = (pass || user).trim() || null;
    } catch {
      basicToken = null;
    }
  }

  const queryToken =
    opts?.allowQueryToken && (req.query as any)?.token ? String((req.query as any).token) : null;

  // Support HttpOnly cookie-based auth (preferred for web clients)
  const cookieToken = (req as any).cookies?.task_os_token ?? null;

  const token = bearer || basicToken || cookieToken || queryToken;

  if (!token) {
    throw new ApiError({
      code: 'UNAUTHORIZED',
      statusCode: 401,
      message: 'Missing auth token'
    });
  }

  const tokenHash = sha256Hex(token);
  const rows = await db
    .select()
    .from(authTokens)
    .where(and(eq(authTokens.tokenHash, tokenHash), eq(authTokens.isRevoked, false)))
    .limit(1);

  const row = rows[0];
  if (!row) {
    throw new ApiError({
      code: 'UNAUTHORIZED',
      statusCode: 401,
      message: 'Invalid or revoked token'
    });
  }

  const actor: Actor = {
    workspaceId: row.workspaceId,
    actorType: row.actorType,
    actorId: row.actorId,
    scopes: row.scopes ?? []
  };

  // RBAC (P3): ensure the token's underlying user is a workspace member.
  // For agents/system actors we rely on scopes only in MVP.
  if (actor.actorType === 'human' || actor.actorType === 'integration') {
    const [m] = await db
      .select()
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, actor.workspaceId), eq(workspaceMembers.userId, actor.actorId)))
      .limit(1);

    if (!m) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Not a workspace member' });
    }
    actor.role = (m.role as any) ?? 'member';

    const [workspace] = await db
      .select({ isPersonal: workspaces.isPersonal })
      .from(workspaces)
      .where(eq(workspaces.id, actor.workspaceId))
      .limit(1);

    if (workspace?.isPersonal && actor.role !== 'boss') {
      throw new ApiError({
        code: 'FORBIDDEN',
        statusCode: 403,
        message: 'Personal workspace is only accessible to its owner'
      });
    }
  }

  (req as any).actor = actor;
  return actor;
}

export function requireScope(actor: Actor, scope: string) {
  // RBAC: scopes are necessary but not sufficient for human/integration actors.
  if (scope === 'write' && (actor.actorType === 'human' || actor.actorType === 'integration')) {
    if (roleRank(actor.role) < roleRank('employee')) {
      throw new ApiError({
        code: 'FORBIDDEN',
        statusCode: 403,
        message: 'Role does not allow write'
      });
    }
  }

  if (scope === 'approve' && (actor.actorType === 'human' || actor.actorType === 'integration')) {
    if (roleRank(actor.role) < roleRank('boss')) {
      throw new ApiError({
        code: 'FORBIDDEN',
        statusCode: 403,
        message: 'Role does not allow approve'
      });
    }
  }

  if (!actor.scopes.includes(scope)) {
    throw new ApiError({
      code: 'FORBIDDEN',
      statusCode: 403,
      message: `Missing scope: ${scope}`
    });
  }
}

export function requireWorkspaceRoleAtLeast(actor: Actor, min: NonNullable<Actor['role']>) {
  if (actor.actorType !== 'human' && actor.actorType !== 'integration') {
    // For now, only enforce workspace roles for user-derived actors.
    return;
  }
  if (roleRank(actor.role) < roleRank(min)) {
    throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: `Role ${min}+ required` });
  }
}
