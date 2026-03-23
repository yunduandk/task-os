import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';

import { createDb } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrator.js';
import { buildApp } from '../src/app.js';
import { sha256Hex } from '../src/http/auth.js';
import { authTokens, lists, users, workspaceMembers, workspaces } from '../src/db/schema.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(here, '..', 'drizzle');

describe('P3 RBAC + workspace members (integration)', () => {
  let baseUrl: string;
  let stop: (() => Promise<void>) | null = null;

  let db: ReturnType<typeof createDb>['db'] | null = null;
  let pool: ReturnType<typeof createDb>['pool'] | null = null;
  let adminConn: string;
  let testDbName: string;
  let adminClient: Client | null = null;

  let wsId: string;
  let listId: string;
  let ownerId: string;
  let adminId: string;
  let guestId: string;
  let ownerToken: string;
  let adminToken: string;
  let guestToken: string;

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

    const ws = (await db!.insert(workspaces).values({ name: 't', createdAt: new Date() }).returning())[0]!;
    wsId = ws.id;

    const owner = (await db!.insert(users).values({ email: 'o@example.com', displayName: 'o', createdAt: new Date() }).returning())[0]!;
    const admin = (await db!.insert(users).values({ email: 'a@example.com', displayName: 'a', createdAt: new Date() }).returning())[0]!;
    const guest = (await db!.insert(users).values({ email: 'g@example.com', displayName: 'g', createdAt: new Date() }).returning())[0]!;
    ownerId = owner.id;
    adminId = admin.id;
    guestId = guest.id;

    await db!.insert(workspaceMembers).values([
      { workspaceId: wsId, userId: ownerId, role: 'owner', createdAt: new Date() } as any,
      { workspaceId: wsId, userId: adminId, role: 'admin', createdAt: new Date() } as any,
      { workspaceId: wsId, userId: guestId, role: 'guest', createdAt: new Date() } as any
    ]);

    const list = (await db!.insert(lists).values({ workspaceId: wsId, name: 'Inbox', sortOrder: 0, createdAt: new Date(), updatedAt: new Date() }).returning())[0]!;
    listId = list.id;

    ownerToken = `t_${Math.random().toString(16).slice(2)}`;
    adminToken = `t_${Math.random().toString(16).slice(2)}`;
    guestToken = `t_${Math.random().toString(16).slice(2)}`;

    await db!.insert(authTokens).values([
      { workspaceId: wsId, actorType: 'human', actorId: ownerId, tokenHash: sha256Hex(ownerToken), scopes: ['read', 'write', 'approve'] },
      { workspaceId: wsId, actorType: 'human', actorId: adminId, tokenHash: sha256Hex(adminToken), scopes: ['read', 'write', 'approve'] },
      { workspaceId: wsId, actorType: 'human', actorId: guestId, tokenHash: sha256Hex(guestToken), scopes: ['read', 'write', 'approve'] }
    ] as any);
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

  it('guest cannot write even if token has write scope', async () => {
    const taskId = randomUUID();
    await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${guestToken}`)
      .send({
        idempotency_key: 'g1',
        operations: [{ type: 'task.create', task: { id: taskId, listId, title: 'x', status: 'todo' } }]
      })
      .expect(403);
  });

  it('guest cannot list workspace members; member/admin/owner can', async () => {
    await request(baseUrl)
      .get('/workspace/members?limit=50')
      .set('authorization', `Bearer ${guestToken}`)
      .expect(403);

    await request(baseUrl)
      .get('/workspace/members?limit=50')
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
  });

  it('owner can add a member via ChangeSet and see them in /workspace/members', async () => {
    const email = `new_${Math.random().toString(16).slice(2)}@example.com`;
    const propose = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({
        idempotency_key: 'm_add_1',
        operations: [{ type: 'workspace.member.add', member: { email, displayName: 'n', role: 'member' } }]
      })
      .expect(201);

    expect(propose.body.changeset.policyDecision).toBe('ALLOW');

    await request(baseUrl)
      .post(`/changesets/${propose.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);

    const res = await request(baseUrl)
      .get('/workspace/members?limit=200')
      .set('authorization', `Bearer ${ownerToken}`)
      .expect(200);

    expect((res.body.members ?? []).some((m: any) => m.user?.email === email && m.role === 'member')).toBe(true);
  });

  it('workspace.member.add updates display name for an existing user', async () => {
    const email = `existing_${Math.random().toString(16).slice(2)}@example.com`;
    const existingUser = (await db!
      .insert(users)
      .values({ email, displayName: 'old-name', createdAt: new Date() })
      .returning())[0]!;

    const propose = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({
        idempotency_key: `m_existing_${Math.random().toString(16).slice(2)}`,
        operations: [
          {
            type: 'workspace.member.add',
            member: {
              email,
              displayName: '备注成员',
              feishuOpenId: `ou_${Math.random().toString(16).slice(2)}`,
              role: 'employee'
            }
          }
        ]
      })
      .expect(201);

    expect(propose.body.changeset.policyDecision).toBe('ALLOW');

    await request(baseUrl)
      .post(`/changesets/${propose.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);

    const [updatedUser] = await db!.select().from(users).where(eq(users.id, existingUser.id)).limit(1);
    expect(updatedUser?.displayName).toBe('备注成员');

    const res = await request(baseUrl)
      .get('/workspace/members?limit=200')
      .set('authorization', `Bearer ${ownerToken}`)
      .expect(200);

    const member = (res.body.members ?? []).find((m: any) => m.user?.id === existingUser.id);
    expect(member?.user?.displayName).toBe('备注成员');
    expect(member?.role).toBe('employee');
  });

  it('admin member management proposals require approval (MVP policy)', async () => {
    const email = `needappr_${Math.random().toString(16).slice(2)}@example.com`;
    const propose = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${adminToken}`)
      .send({
        idempotency_key: 'm_add_2',
        operations: [{ type: 'workspace.member.add', member: { email, displayName: 'n2', role: 'guest' } }]
      })
      .expect(201);

    expect(propose.body.changeset.policyDecision).toBe('REQUIRE_APPROVAL');
  });
});
