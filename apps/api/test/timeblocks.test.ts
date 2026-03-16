import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';

import { createDb } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrator.js';
import { buildApp } from '../src/app.js';
import { sha256Hex } from '../src/http/auth.js';
import { authTokens, lists, users, workspaceMembers, workspaces } from '../src/db/schema.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(here, '..', 'drizzle');

describe('TimeBlocks (integration)', () => {
  let baseUrl: string;
  let stop: (() => Promise<void>) | null = null;
  let token: string;
  let workspaceId: string;
  let userId: string;
  let listId: string;
  let db: ReturnType<typeof createDb>['db'] | null = null;
  let pool: ReturnType<typeof createDb>['pool'] | null = null;
  let adminConn: string;
  let testDbName: string;
  let adminClient: Client | null = null;

  beforeAll(async () => {
    adminConn =
      process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
    testDbName = `task_os_test_${Math.random().toString(16).slice(2)}`;
    const testDbUrl =
      process.env.TEST_DATABASE_URL ?? `postgres://postgres:postgres@localhost:5432/${testDbName}`;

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

    const user = (
      await db!
        .insert(users)
        .values({ email: 'u@example.com', displayName: 'u', createdAt: new Date() })
        .returning()
    )[0]!;
    userId = user.id;

    await db!.insert(workspaceMembers).values({ workspaceId, userId, role: 'boss', createdAt: new Date() });

    const list = (
      await db!
        .insert(lists)
        .values({ workspaceId, name: 'Inbox', sortOrder: 0, createdAt: new Date(), updatedAt: new Date() })
        .returning()
    )[0]!;
    listId = list.id;

    token = `t_${Math.random().toString(16).slice(2)}`;
    await db!.insert(authTokens).values({
      workspaceId,
      actorType: 'human',
      actorId: userId,
      tokenHash: sha256Hex(token),
      scopes: ['read', 'write', 'approve']
    });
  }, 120_000);

  afterAll(async () => {
    if (stop) await stop();
    if (pool) await pool.end();
    if (adminClient) {
      await adminClient.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`,
        [testDbName]
      );
      await adminClient.query(`DROP DATABASE IF EXISTS ${testDbName}`);
      await adminClient.end();
    }
  }, 120_000);

  it('creates, moves, deletes a timeblock through the ChangeSet pipeline', async () => {
    // Anchor a task to associate (optional in MVP).
    const taskId = randomUUID();
    const taskPropose = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'tb_task_1',
        operations: [{ type: 'task.create', task: { id: taskId, listId, title: 'TB Task', status: 'todo' } }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${taskPropose.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const day = new Date();
    day.setHours(0, 0, 0, 0);
    const start = new Date(day.getTime() + 9 * 60 * 60000);
    const end = new Date(day.getTime() + 10 * 60 * 60000);

    const propose = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'tb_1',
        operations: [
          {
            type: 'timeblock.create',
            timeblock: { title: 'Focus', taskId: taskId ?? undefined, startAt: start.toISOString(), endAt: end.toISOString() }
          }
        ]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${propose.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const feed1 = await request(baseUrl)
      .get(`/timeblocks?from=${encodeURIComponent(day.toISOString())}&to=${encodeURIComponent(new Date(day.getTime() + 24 * 3600 * 1000).toISOString())}`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    const created = (feed1.body.time_blocks as any[]).find((b) => b.title === 'Focus');
    expect(created).toBeTruthy();

    const moveStart = new Date(start.getTime() + 30 * 60000);
    const moveEnd = new Date(end.getTime() + 30 * 60000);

    const move = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'tb_move_1',
        operations: [{ type: 'timeblock.move', timeblockId: created.id, startAt: moveStart.toISOString(), endAt: moveEnd.toISOString(), expectedVersion: created.version }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${move.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const feed2 = await request(baseUrl)
      .get(`/timeblocks?from=${encodeURIComponent(day.toISOString())}&to=${encodeURIComponent(new Date(day.getTime() + 24 * 3600 * 1000).toISOString())}`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    const moved = (feed2.body.time_blocks as any[]).find((b) => b.id === created.id);
    expect(moved).toBeTruthy();
    expect(new Date(moved.startAt).toISOString()).toBe(moveStart.toISOString());

    const del = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'tb_del_1',
        operations: [{ type: 'timeblock.delete', timeblockId: created.id, expectedVersion: moved.version }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${del.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const feed3 = await request(baseUrl)
      .get(`/timeblocks?from=${encodeURIComponent(day.toISOString())}&to=${encodeURIComponent(new Date(day.getTime() + 24 * 3600 * 1000).toISOString())}`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    expect((feed3.body.time_blocks as any[]).some((b) => b.id === created.id)).toBe(false);
  });
});
