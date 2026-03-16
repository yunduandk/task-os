import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { Client } from 'pg';
import { and, eq } from 'drizzle-orm';

import { createDb } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrator.js';
import { buildApp } from '../src/app.js';
import { sha256Hex } from '../src/http/auth.js';
import {
  authTokens,
  lists,
  outboxEvents,
  tasks,
  users,
  workspaceMembers,
  workspaces
} from '../src/db/schema.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(here, '..', 'drizzle');

describe('Sync API (integration)', () => {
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

  it('sync/push proposes and auto-applies ALLOW changes', async () => {
    const res = await request(baseUrl)
      .post('/sync/push')
      .set('authorization', `Bearer ${token}`)
      .send({
        auto_apply: true,
        entries: [
          {
            idempotency_key: 'sync_push_1',
            operations: [{ type: 'task.create', task: { listId, title: 'S1', status: 'todo' } }]
          }
        ]
      })
      .expect(200);

    expect(res.body.results).toHaveLength(1);
    expect(res.body.results[0].idempotency_key).toBe('sync_push_1');
    expect(res.body.results[0].applied).toBe(true);
    expect(res.body.results[0].changeset?.id).toBeTruthy();

    const rows = await db!.select().from(tasks).where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.title, 'S1')));
    expect(rows).toHaveLength(1);
  });

  it('sync/push is idempotent per entry.idempotency_key', async () => {
    const r1 = await request(baseUrl)
      .post('/sync/push')
      .set('authorization', `Bearer ${token}`)
      .send({
        auto_apply: true,
        entries: [
          {
            idempotency_key: 'sync_push_idem',
            operations: [{ type: 'task.create', task: { listId, title: 'IDEM', status: 'todo' } }]
          }
        ]
      })
      .expect(200);

    const r2 = await request(baseUrl)
      .post('/sync/push')
      .set('authorization', `Bearer ${token}`)
      .send({
        auto_apply: true,
        entries: [
          {
            idempotency_key: 'sync_push_idem',
            operations: [{ type: 'task.create', task: { listId, title: 'IDEM', status: 'todo' } }]
          }
        ]
      })
      .expect(200);

    expect(r1.body.results[0].changeset.id).toBe(r2.body.results[0].changeset.id);
    expect(r2.body.results[0].applied).toBe(true);

    const rows = await db!.select().from(tasks).where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.title, 'IDEM')));
    expect(rows).toHaveLength(1);
  });

  it('sync/feed returns outbox events after cursor', async () => {
    // Ensure at least one known event exists.
    const push = await request(baseUrl)
      .post('/sync/push')
      .set('authorization', `Bearer ${token}`)
      .send({
        auto_apply: true,
        entries: [
          {
            idempotency_key: 'sync_feed_1',
            operations: [{ type: 'task.create', task: { listId, title: 'FEED', status: 'todo' } }]
          }
        ]
      })
      .expect(200);

    const csId = push.body.results[0].changeset.id as string;

    // Find a cursor before the latest events.
    const latest = await db!
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.workspaceId, workspaceId))
      .orderBy(outboxEvents.id)
      .limit(10000);

    const csProposed = latest.find((e: any) => e.eventType === 'changeset.proposed' && e.aggregateId === csId);
    expect(csProposed).toBeTruthy();

    const feed = await request(baseUrl)
      .get(`/sync/feed?cursor=${Number(csProposed!.id) - 1}&limit=50`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    const events: any[] = feed.body.events;
    expect(events.length).toBeGreaterThan(0);
    expect(events.some((e) => e.event_type === 'changeset.proposed')).toBe(true);
    expect(feed.body.next_cursor).toBeGreaterThanOrEqual(Number(csProposed!.id));
  });
});
