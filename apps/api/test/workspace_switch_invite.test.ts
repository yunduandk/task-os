import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { Client } from 'pg';
import { eq } from 'drizzle-orm';

import { createDb } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrator.js';
import { buildApp } from '../src/app.js';
import { sha256Hex } from '../src/http/auth.js';
import { authTokens, users, workspaceMembers, workspaces } from '../src/db/schema.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(here, '..', 'drizzle');

describe('workspace switching + invite scoping', () => {
  let baseUrl = '';
  let stop: (() => Promise<void>) | null = null;

  let db: ReturnType<typeof createDb>['db'] | null = null;
  let pool: ReturnType<typeof createDb>['pool'] | null = null;
  let adminConn = '';
  let testDbName = '';
  let adminClient: Client | null = null;

  let workspaceAId = '';
  let workspaceBId = '';
  let userId = '';
  let existingInviteeId = '';
  let workspaceAToken = '';

  beforeAll(async () => {
    adminConn = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
    testDbName = `task_os_test_${Math.random().toString(16).slice(2)}`;
    const testDbUrl = process.env.TEST_DATABASE_URL ?? `postgres://postgres:postgres@localhost:5432/${testDbName}`;

    adminClient = new Client({ connectionString: adminConn });
    await adminClient.connect();
    await adminClient.query(`CREATE DATABASE ${testDbName}`);

    const { db: _db, pool: _pool } = createDb(testDbUrl);
    db = _db;
    pool = _pool;
    await runMigrations({ db, migrationsFolder });

    const app = await buildApp({ db, corsOrigin: true, logPretty: false, rateLimitEnabled: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    stop = async () => {
      await app.close();
    };

    const [user] = await db!.insert(users).values({
      email: 'boss@example.com',
      displayName: 'Boss',
      createdAt: new Date()
    }).returning();
    if (!user) throw new Error('Failed to seed user');
    userId = user.id;

    const [existingInvitee] = await db!.insert(users).values({
      email: 'member@example.com',
      displayName: 'Existing Member',
      feishuOpenId: 'ou_existing_member',
      createdAt: new Date()
    }).returning();
    if (!existingInvitee) throw new Error('Failed to seed invitee user');
    existingInviteeId = existingInvitee.id;

    const [workspaceA] = await db!.insert(workspaces).values({ name: 'Workspace A', createdAt: new Date() }).returning();
    const [workspaceB] = await db!.insert(workspaces).values({ name: 'Workspace B', createdAt: new Date() }).returning();
    if (!workspaceA || !workspaceB) throw new Error('Failed to seed workspaces');
    workspaceAId = workspaceA.id;
    workspaceBId = workspaceB.id;

    await db!.insert(workspaceMembers).values([
      { workspaceId: workspaceAId, userId, role: 'boss', createdAt: new Date() } as any,
      { workspaceId: workspaceBId, userId, role: 'boss', createdAt: new Date() } as any
    ]);

    workspaceAToken = `t_${Math.random().toString(16).slice(2)}`;
    await db!.insert(authTokens).values({
      workspaceId: workspaceAId,
      actorType: 'human',
      actorId: userId,
      tokenHash: sha256Hex(workspaceAToken),
      scopes: ['read', 'write', 'approve'],
      createdAt: new Date()
    } as any);
  }, 120_000);

  afterAll(async () => {
    if (stop) await stop();
    if (pool) await pool.end();
    if (adminClient) {
      await adminClient.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`, [testDbName]);
      await adminClient.query(`DROP DATABASE IF EXISTS ${testDbName}`);
      await adminClient.end();
    }
  }, 120_000);

  it('switches session to another workspace membership and scopes invite endpoints to current workspace', async () => {
    await request(baseUrl)
      .post(`/workspaces/${workspaceBId}/invite`)
      .set('authorization', `Bearer ${workspaceAToken}`)
      .send({
        email: 'wrong-context@example.com',
        feishuOpenId: 'ou_wrong_context',
        role: 'employee'
      })
      .expect(403);

    const switchRes = await request(baseUrl)
      .post(`/workspaces/${workspaceBId}/switch`)
      .set('authorization', `Bearer ${workspaceAToken}`)
      .send({ return_token: true })
      .expect(200);

    expect(switchRes.body.ok).toBe(true);
    expect(switchRes.body.workspace?.id).toBe(workspaceBId);
    expect(typeof switchRes.body.token).toBe('string');

    const switchedToken = switchRes.body.token as string;

    const meRes = await request(baseUrl)
      .get('/me')
      .set('authorization', `Bearer ${switchedToken}`)
      .expect(200);

    expect(meRes.body.actor?.workspaceId).toBe(workspaceBId);
    expect(meRes.body.actor?.role).toBe('boss');

    await request(baseUrl)
      .post(`/workspaces/${workspaceBId}/invite`)
      .set('authorization', `Bearer ${switchedToken}`)
      .send({
        email: 'invitee@example.com',
        feishuOpenId: 'ou_invitee',
        role: 'employee'
      })
      .expect(200);

    const invitationsRes = await request(baseUrl)
      .get(`/workspaces/${workspaceBId}/invitations`)
      .set('authorization', `Bearer ${switchedToken}`)
      .expect(200);

    expect((invitationsRes.body.invitations ?? []).some((inv: any) => inv.email === 'invitee@example.com')).toBe(true);
  });

  it('uses the existing account Feishu open_id when inviting an existing user', async () => {
    const switchRes = await request(baseUrl)
      .post(`/workspaces/${workspaceBId}/switch`)
      .set('authorization', `Bearer ${workspaceAToken}`)
      .send({ return_token: true })
      .expect(200);

    const switchedToken = switchRes.body.token as string;

    const inviteRes = await request(baseUrl)
      .post(`/workspaces/${workspaceBId}/invite`)
      .set('authorization', `Bearer ${switchedToken}`)
      .send({
        email: 'member@example.com',
        feishuOpenId: 'ou_wrong_value_from_inviter',
        role: 'employee'
      })
      .expect(200);

    expect(inviteRes.body.invitation?.feishuOpenId).toBe('ou_existing_member');

    const invitationsRes = await request(baseUrl)
      .get(`/workspaces/${workspaceBId}/invitations`)
      .set('authorization', `Bearer ${switchedToken}`)
      .expect(200);

    const invitation = (invitationsRes.body.invitations ?? []).find((inv: any) => inv.email === 'member@example.com');
    expect(invitation?.feishuOpenId).toBe('ou_existing_member');

    const membershipRows = await db!
      .select()
      .from(workspaceMembers)
      .where(eq(workspaceMembers.workspaceId, workspaceBId));

    expect(membershipRows.some((row: any) => row.userId === existingInviteeId)).toBe(false);
  });
});
