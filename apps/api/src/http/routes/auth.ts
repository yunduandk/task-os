import type { FastifyInstance } from 'fastify';
import type { AppContext, RouteModule } from './types.js';
import { z, and, eq, or, randomUUID, gt, desc } from './types.js';
import { requireActor, requireScope, requireWorkspaceRoleAtLeast, sha256Hex, ApiError, snapshotMetrics, isLoopbackIp, devBootstrapEnabled, authTokens, users, workspaces, workspaceMembers, agentPrincipals, lists, emailVerificationCodes } from './utils.js';
import { hash, compare } from 'bcrypt';
import {
  sendVerificationCodeEmail,
  getUserByEmail,
  getFirstWorkspaceForUser,
  ensureSystemWorkspace,
  SYSTEM_WORKSPACE_ID
} from '../../domain/email_dispatch.js';

export const registerAuthRoutes: RouteModule = (app: FastifyInstance, ctx: AppContext) => {
  const { db } = ctx;

  // Health check
  app.get('/health', async () => ({ ok: true }));

  // Auth endpoints for HttpOnly cookie-based authentication
  // Login: exchange a token for an HttpOnly cookie
  app.post('/auth/login', async (req, reply) => {
    const body = z.object({ token: z.string().min(1) }).parse(req.body ?? {});

    // Validate the token exists and is not revoked
    const tokenHash = sha256Hex(body.token);
    const rows = await db
      .select()
      .from(authTokens)
      .where(and(eq(authTokens.tokenHash, tokenHash), eq(authTokens.isRevoked, false)))
      .limit(1);

    const row = rows[0];
    if (!row) {
      throw new ApiError({ code: 'UNAUTHORIZED', statusCode: 401, message: 'Invalid token' });
    }

    // Set HttpOnly cookie with security options
    reply.setCookie('task_os_token', body.token, {
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      path: '/',
      maxAge: 30 * 24 * 60 * 60 // 30 days
    });

    return {
      actor: {
        workspaceId: row.workspaceId,
        actorType: row.actorType,
        actorId: row.actorId,
        scopes: row.scopes ?? []
      }
    };
  });

  // Logout: clear the auth cookie
  app.post('/auth/logout', async (req, reply) => {
    reply.clearCookie('task_os_token', {
      path: '/',
      httpOnly: true,
      secure: false,
      sameSite: 'lax'
    });
    return { ok: true };
  });

  // GET logout: browser redirect clears cookie and redirects to home
  app.get('/auth/logout', async (req, reply) => {
    reply.clearCookie('task_os_token', {
      path: '/',
      httpOnly: true,
      secure: false,
      sameSite: 'lax'
    });
    reply.redirect('/');
  });

  // Check auth status
  app.get('/auth/me', async (req) => {
    const actor = await requireActor(db, req);
    return { actor };
  });

  // --- Email Verification Code Authentication ---

  // Rate limiting cache for verification code requests (in-memory, per instance)
  const emailRateLimitMap = new Map<string, { count: number; resetAt: number }>();
  const ipRateLimitMap = new Map<string, { count: number; resetAt: number }>();

  function checkRateLimit(map: Map<string, { count: number; resetAt: number }>, key: string, maxCount: number, windowMs: number): boolean {
    const now = Date.now();
    const entry = map.get(key);
    if (!entry || now > entry.resetAt) {
      map.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (entry.count >= maxCount) {
      return false;
    }
    entry.count++;
    return true;
  }

  // Cleanup old entries every 5 minutes
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of emailRateLimitMap.entries()) {
      if (now > entry.resetAt) emailRateLimitMap.delete(key);
    }
    for (const [key, entry] of ipRateLimitMap.entries()) {
      if (now > entry.resetAt) ipRateLimitMap.delete(key);
    }
  }, 5 * 60 * 1000);

  // Send verification code to email
  app.post('/auth/email/code', async (req, reply) => {
    const body = z.object({
      email: z.string().email('Invalid email format')
    }).parse(req.body ?? {});

    const email = body.email.toLowerCase().trim();

    // Check IP rate limit (3 requests per minute per IP)
    const clientIp = req.ip || 'unknown';
    if (!checkRateLimit(ipRateLimitMap, clientIp, 3, 60_000)) {
      throw new ApiError({ code: 'RATE_LIMITED', statusCode: 429, message: 'Too many requests. Please wait a moment.' });
    }

    // Check email rate limit (1 request per 60 seconds per email)
    if (!checkRateLimit(emailRateLimitMap, email, 1, 60_000)) {
      throw new ApiError({ code: 'RATE_LIMITED', statusCode: 429, message: 'Please wait 60 seconds before requesting a new code.' });
    }

    // Ensure system workspace exists
    await ensureSystemWorkspace(db);

    // Generate 6-digit verification code
    const code = Math.floor(100000 + Math.random() * 900000).toString();

    // Hash the code with bcrypt
    const hashedCode = await hash(code, 10);

    // Set expiration to 5 minutes from now
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    const now = new Date();

    // Invalidate any existing unused codes for this email
    await db
      .update(emailVerificationCodes)
      .set({ isUsed: true, usedAt: now })
      .where(and(
        eq(emailVerificationCodes.email, email),
        eq(emailVerificationCodes.isUsed, false)
      ));

    // Store the new code
    await db.insert(emailVerificationCodes).values({
      email,
      code: hashedCode,
      purpose: 'login',
      expiresAt,
      createdAt: now
    });

    // In development mode, skip email sending and return the code
    const isDev = process.env.NODE_ENV !== 'production' || process.env.TASK_OS_DEV_EMAIL === '1';

    if (isDev) {
      // Dev mode: return the code directly for testing
      return {
        ok: true,
        message: 'Verification code sent (dev mode)',
        _dev_code: code // Only in dev mode
      };
    }

    // Send verification email
    const result = await sendVerificationCodeEmail({
      db,
      toEmail: email,
      code,
      expiresInMinutes: 5
    });

    if (!result.ok) {
      throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: `Failed to send email: ${result.error}` });
    }

    return { ok: true, message: 'Verification code sent' };
  });

  // Verify code and login/register
  app.post('/auth/email/verify', async (req, reply) => {
    const body = z.object({
      email: z.string().email('Invalid email format'),
      code: z.string().length(6, 'Code must be 6 digits'),
      displayName: z.string().min(1).max(100).optional(),
      return_token: z.boolean().optional()
    }).parse(req.body ?? {});

    const email = body.email.toLowerCase().trim();
    const now = new Date();

    // Find the most recent unused code for this email
    const [verificationRecord] = await db
      .select()
      .from(emailVerificationCodes)
      .where(and(
        eq(emailVerificationCodes.email, email),
        eq(emailVerificationCodes.isUsed, false),
        gt(emailVerificationCodes.expiresAt, now) // Not expired (expiresAt > now)
      ))
      .orderBy(desc(emailVerificationCodes.createdAt))
      .limit(1);

    if (!verificationRecord) {
      throw new ApiError({ code: 'BAD_REQUEST', statusCode: 400, message: 'Invalid or expired verification code' });
    }

    // Check attempt limit
    if (verificationRecord.attempts >= 5) {
      throw new ApiError({ code: 'BAD_REQUEST', statusCode: 400, message: 'Too many failed attempts. Please request a new code.' });
    }

    // Verify the code
    const isValidCode = await compare(body.code, verificationRecord.code);

    if (!isValidCode) {
      // Increment attempts
      await db
        .update(emailVerificationCodes)
        .set({ attempts: verificationRecord.attempts + 1 })
        .where(eq(emailVerificationCodes.id, verificationRecord.id));

      const remaining = 5 - (verificationRecord.attempts + 1);
      throw new ApiError({
        code: 'BAD_REQUEST',
        statusCode: 400,
        message: `Invalid verification code. ${remaining} attempts remaining.`
      });
    }

    // Mark code as used
    await db
      .update(emailVerificationCodes)
      .set({ isUsed: true, usedAt: now })
      .where(eq(emailVerificationCodes.id, verificationRecord.id));

    // Check if user exists
    let user = await getUserByEmail({ db, email });
    let isNewUser = false;
    let workspace: { id: string; name: string } | null = null;

    if (!user) {
      // Create new user
      isNewUser = true;
      const displayName = body.displayName || email.split('@')[0];

      const [newUser] = await db
        .insert(users)
        .values({
          email,
          displayName,
          createdAt: now
        })
        .returning();

      if (!newUser) {
        throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create user' });
      }
      user = {
        id: newUser.id,
        email: newUser.email,
        displayName: newUser.displayName,
        passwordHash: newUser.passwordHash ?? null
      };

      // Create a new workspace for the user
      const [newWorkspace] = await db
        .insert(workspaces)
        .values({
          name: `${displayName}'s Workspace`,
          createdAt: now
        })
        .returning();

      if (!newWorkspace) {
        throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create workspace' });
      }
      workspace = { id: newWorkspace.id, name: newWorkspace.name };

      // Add user to workspace as boss
      await db.insert(workspaceMembers).values({
        workspaceId: newWorkspace.id,
        userId: newUser.id,
        role: 'boss',
        createdAt: now
      });

      // Create default "Inbox" list
      await db.insert(lists).values({
        workspaceId: newWorkspace.id,
        name: 'Inbox',
        sortOrder: 0,
        status: 'active',
        createdAt: now,
        updatedAt: now
      });
    } else {
      // Get user's first workspace
      workspace = await getFirstWorkspaceForUser({ db, userId: user.id });
      if (!workspace) {
        // User exists but has no workspace - create one
        const [newWorkspace] = await db
          .insert(workspaces)
          .values({
            name: `${user.displayName}'s Workspace`,
            createdAt: now
          })
          .returning();

        if (!newWorkspace) {
          throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create workspace' });
        }
        workspace = { id: newWorkspace.id, name: newWorkspace.name };

        // Add user to workspace as boss
        await db.insert(workspaceMembers).values({
          workspaceId: newWorkspace.id,
          userId: user.id,
          role: 'boss',
          createdAt: now
        });

        // Create default "Inbox" list
        await db.insert(lists).values({
          workspaceId: newWorkspace.id,
          name: 'Inbox',
          sortOrder: 0,
          status: 'active',
          createdAt: now,
          updatedAt: now
        });
      }
    }

    if (!workspace) {
      throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to get or create workspace' });
    }
    if (!user) {
      throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to resolve user' });
    }

    // Generate auth token
    const token = `email_${randomUUID().replaceAll('-', '')}`;
    const tokenHash = sha256Hex(token);

    await db.insert(authTokens).values({
      workspaceId: workspace.id,
      actorType: 'human',
      actorId: user.id,
      tokenHash,
      scopes: ['read', 'write', 'approve'],
      createdAt: now
    });

    // Set HttpOnly cookie (skip for desktop clients that request token in body)
    if (!body.return_token) {
      reply.setCookie('task_os_token', token, {
        httpOnly: true,
        secure: false,
        sameSite: 'lax',
        path: '/',
        maxAge: 30 * 24 * 60 * 60 // 30 days
      });
    }

    return {
      ok: true,
      is_new_user: isNewUser,
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName
      },
      workspace: {
        id: workspace.id,
        name: workspace.name
      },
      // Desktop clients receive the token directly instead of a cookie
      ...(body.return_token ? { token } : {})
    };
  });

  // Metrics endpoint
  app.get('/metrics', async (req, reply) => {
    // MVP: allow unauthenticated metrics from localhost, otherwise require admin+read.
    if (!isLoopbackIp(req.ip)) {
      const actor = await requireActor(db, req);
      requireScope(actor, 'read');
      requireWorkspaceRoleAtLeast(actor, 'manager');
    }
    reply.header('content-type', 'application/json; charset=utf-8');
    return snapshotMetrics();
  });

  // --- Dev bootstrap ---
  // One-click local dev bootstrap for the web UI (avoid manual token copy).
  app.post('/dev/bootstrap', async (req, reply) => {
    if (!devBootstrapEnabled(req)) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Dev bootstrap disabled' });
    }

    const now = new Date();
    const WORKSPACE_NAME = process.env.SEED_WORKSPACE_NAME ?? 'Demo Workspace';
    const USER_EMAIL = process.env.SEED_USER_EMAIL ?? 'demo@example.com';
    const USER_NAME = process.env.SEED_USER_NAME ?? 'Demo User';
    const AGENT_NAME = process.env.SEED_AGENT_NAME ?? 'demo-agent';

    const ws =
      (await db.select().from(workspaces).where(eq(workspaces.name, WORKSPACE_NAME)).limit(1))[0] ??
      (await db.insert(workspaces).values({ name: WORKSPACE_NAME, createdAt: now }).returning())[0];
    if (!ws) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create workspace' });

    const user =
      (await db.select().from(users).where(eq(users.email, USER_EMAIL)).limit(1))[0] ??
      (await db.insert(users).values({ email: USER_EMAIL, displayName: USER_NAME, createdAt: now }).returning())[0];
    if (!user) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create user' });

    const member =
      (await db.select().from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, ws.id), eq(workspaceMembers.userId, user.id)))
        .limit(1))[0] ??
      (await db.insert(workspaceMembers).values({ workspaceId: ws.id, userId: user.id, role: 'boss', createdAt: now }).returning())[0];
    if (!member) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create member' });

    const inboxList =
      (await db.select().from(lists)
        .where(and(eq(lists.workspaceId, ws.id), eq(lists.name, 'Inbox')))
        .limit(1))[0] ??
      (await db.insert(lists).values({ workspaceId: ws.id, name: 'Inbox', sortOrder: 0, createdAt: now, updatedAt: now }).returning())[0];
    if (!inboxList) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create list' });

    const agent =
      (await db.select().from(agentPrincipals)
        .where(and(eq(agentPrincipals.workspaceId, ws.id), eq(agentPrincipals.name, AGENT_NAME)))
        .limit(1))[0] ??
      (await db.insert(agentPrincipals).values({ workspaceId: ws.id, name: AGENT_NAME, createdAt: now }).returning())[0];
    if (!agent) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create agent principal' });

    // Revoke old demo tokens
    await db.update(authTokens)
      .set({ isRevoked: true, revokedAt: now })
      .where(and(
        eq(authTokens.workspaceId, ws.id),
        or(
          and(eq(authTokens.actorType, 'human'), eq(authTokens.actorId, user.id)),
          and(eq(authTokens.actorType, 'agent'), eq(authTokens.actorId, agent.id))
        )
      ));

    const humanToken = `human_${randomUUID().replaceAll('-', '')}`;
    const agentToken = `agent_${randomUUID().replaceAll('-', '')}`;

    await db.insert(authTokens).values([
      { workspaceId: ws.id, actorType: 'human', actorId: user.id, tokenHash: sha256Hex(humanToken), scopes: ['read', 'write', 'approve'] },
      { workspaceId: ws.id, actorType: 'agent', actorId: agent.id, tokenHash: sha256Hex(agentToken), scopes: ['read', 'write'] }
    ]);

    // Set cookie for immediate use
    reply.setCookie('task_os_token', humanToken, {
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      path: '/',
      maxAge: 30 * 24 * 60 * 60
    });

    return {
      workspace: { id: ws.id, name: ws.name },
      user: { id: user.id, email: user.email, display_name: user.displayName },
      list: { id: inboxList.id, name: inboxList.name },
      tokens: { human: humanToken, agent: agentToken }
    };
  });

  // Current user info
  app.get('/me', async (req) => {
    const actor = await requireActor(db, req);
    return { actor };
  });
};
