import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { Client } from 'pg';

import { createDb } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrator.js';
import { buildApp } from '../src/app.js';
import { sha256Hex } from '../src/http/auth.js';
import { authTokens, lists, users, workspaceMembers, workspaces } from '../src/db/schema.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(here, '..', 'drizzle');

describe('Push (MVP)', () => {
  let baseUrl: string;
  let stop: (() => Promise<void>) | null = null;
  let token: string;
  let token2: string;
  let workspaceId: string;
  let userId: string;
  let userId2: string;
  let listId: string;
  let db: ReturnType<typeof createDb>['db'] | null = null;
  let pool: ReturnType<typeof createDb>['pool'] | null = null;
  let adminConn: string;
  let testDbName: string;
  let testDbUrl: string;
  let adminClient: Client | null = null;

  beforeAll(async () => {
    adminConn =
      process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
    testDbName = `task_os_test_${Math.random().toString(16).slice(2)}`;
    testDbUrl = process.env.TEST_DATABASE_URL ?? `postgres://postgres:postgres@localhost:5432/${testDbName}`;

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
    workspaceId = ws.id;

    const user = (await db!.insert(users).values({ email: 'u@example.com', displayName: 'u', createdAt: new Date() }).returning())[0]!;
    userId = user.id;
    const user2 = (await db!.insert(users).values({ email: 'u2@example.com', displayName: 'u2', createdAt: new Date() }).returning())[0]!;
    userId2 = user2.id;

    await db!.insert(workspaceMembers).values({ workspaceId, userId, role: 'boss', createdAt: new Date() });
    await db!.insert(workspaceMembers).values({ workspaceId, userId: userId2, role: 'employee', createdAt: new Date() });

    const list = (await db!.insert(lists).values({ workspaceId, name: 'Inbox', sortOrder: 0, createdAt: new Date(), updatedAt: new Date() }).returning())[0]!;
    listId = list.id;

    token = `t_${Math.random().toString(16).slice(2)}`;
    await db!.insert(authTokens).values({
      workspaceId,
      actorType: 'human',
      actorId: userId,
      tokenHash: sha256Hex(token),
      scopes: ['read', 'write', 'approve']
    });
    token2 = `t_${Math.random().toString(16).slice(2)}`;
    await db!.insert(authTokens).values({
      workspaceId,
      actorType: 'human',
      actorId: userId2,
      tokenHash: sha256Hex(token2),
      scopes: ['read', 'write']
    });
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

  it('registers a device and produces a push_delivery on reminder tick (dev provider)', async () => {
    // Register a dev push device.
    await request(baseUrl)
      .post('/push/devices:register')
      .set('authorization', `Bearer ${token}`)
      .send({ provider: 'dev', platform: 'unknown', token: 'dev_token_1234567890', label: 'test' })
      .expect(200);
    await request(baseUrl)
      .post('/push/devices:register')
      .set('authorization', `Bearer ${token2}`)
      .send({ provider: 'dev', platform: 'unknown', token: 'dev_token_2234567890', label: 'other' })
      .expect(200);

    // Create a task.
    const taskId = randomUUID();
    const cs1 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 't1',
        operations: [{ type: 'task.create', task: { id: taskId, listId, title: 'A', status: 'todo', sourceType: 'human', sourceRef: 'test' } }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${cs1.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);
    const csAssign = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'assign_notify_u1',
        operations: [{ type: 'task.update', taskId, patch: { notifyUserId: userId } }]
      })
      .expect(201);
    await request(baseUrl)
      .post(`/changesets/${csAssign.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    // Create an absolute reminder in the past so it is due immediately.
    const remindAt = new Date(Date.now() - 60_000).toISOString();
    const cs2 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'r1',
        operations: [{ type: 'reminder.create', taskId, kind: 'absolute', remindAt, tzid: 'UTC' }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${cs2.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const tick = await request(baseUrl)
      .post('/reminders/tick?limit=50')
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    expect(tick.body?.created_notifications).toBeGreaterThanOrEqual(1);
    expect(tick.body?.push?.sent ?? 0).toBeGreaterThanOrEqual(1);

    const deliveries = await request(baseUrl)
      .get('/push/deliveries?limit=50')
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    expect(Array.isArray(deliveries.body?.deliveries)).toBe(true);
    expect(deliveries.body.deliveries.length).toBe(1);

    const user2View = await request(baseUrl)
      .get('/notifications?limit=50')
      .set('authorization', `Bearer ${token2}`)
      .expect(200);
    expect((user2View.body.notifications ?? []).length).toBe(0);
  });
});
