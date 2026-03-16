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
import { authTokens, lists, tasks, timeBlocks, users, workspaceMembers, workspaces } from '../src/db/schema.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(here, '..', 'drizzle');

describe('Planning week (integration)', () => {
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

  it('proposes a Plan Week ChangeSet that creates TimeBlocks (requires approval for batch)', async () => {
    // Use a fixed historical week (avoid coupling to wall clock); disable "start_from_today" in request.
    const weekStart = '2026-02-09'; // Monday (UTC) for test purposes
    const rangeStart = new Date(`${weekStart}T00:00:00.000Z`);
    const rangeEnd = new Date(`${weekStart}T23:59:59.999Z`);
    rangeEnd.setUTCDate(rangeEnd.getUTCDate() + 5); // inclusive-ish window for query

    // Two tasks due within the week.
    const t1 = randomUUID();
    const t2 = randomUUID();
    await db!.insert(tasks).values([
      {
        id: t1,
        workspaceId,
        listId,
        title: 'Task A',
        status: 'todo',
        priority: 1,
        dueAt: new Date(`${weekStart}T12:00:00.000Z`),
        estimatedMinutes: 60,
        createdAt: new Date(),
        updatedAt: new Date()
      } as any,
      {
        id: t2,
        workspaceId,
        listId,
        title: 'Task B',
        status: 'todo',
        priority: 0,
        dueAt: new Date(`${weekStart}T15:00:00.000Z`),
        estimatedMinutes: 60,
        createdAt: new Date(),
        updatedAt: new Date()
      } as any
    ]);

    // Existing busy block 09:00-10:00 on weekStart (no task association).
    await db!.insert(timeBlocks).values({
      id: randomUUID(),
      workspaceId,
      taskId: null,
      title: 'Busy',
      startAt: new Date(`${weekStart}T09:00:00.000Z`),
      endAt: new Date(`${weekStart}T10:00:00.000Z`),
      createdAt: new Date(),
      updatedAt: new Date()
    } as any);

    const dry = await request(baseUrl)
      .post('/planning/week:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'plan_week_dry_1',
        dry_run: true,
        week_start: weekStart,
        tzid: 'UTC',
        days: 5,
        work_start: '09:00',
        work_end: '12:00',
        max_tasks: 50,
        start_from_today: false,
        clamp_start_to_now: false,
        include_overdue: true,
        include_within_range: true
      })
      .expect(200);

    expect(dry.body.changeset.id).toBe('dry_run');
    expect(dry.body.plan.kind).toBe('plan_week');
    expect(Array.isArray(dry.body.plan.scheduled)).toBe(true);
    expect(dry.body.plan.scheduled.length).toBe(2);

    const proposed = await request(baseUrl)
      .post('/planning/week:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'plan_week_1',
        week_start: weekStart,
        tzid: 'UTC',
        days: 5,
        work_start: '09:00',
        work_end: '12:00',
        max_tasks: 50,
        start_from_today: false,
        clamp_start_to_now: false
      })
      .expect(201);

    expect(proposed.body.agent_run.status).toBe('succeeded');
    expect(proposed.body.changeset.policyDecision).toBe('REQUIRE_APPROVAL');
    expect(proposed.body.changeset.status).toBe('requires_approval');

    const approvals = await request(baseUrl)
      .get('/approvals?decision=pending')
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    const row = (approvals.body.approvals as any[]).find((r) => r.changeset.id === proposed.body.changeset.id);
    expect(row).toBeTruthy();

    await request(baseUrl)
      .post(`/approvals/${row.approval.id}/approve`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    await request(baseUrl)
      .post(`/changesets/${proposed.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const feed = await request(baseUrl)
      .get(
        `/timeblocks?from=${encodeURIComponent(rangeStart.toISOString())}&to=${encodeURIComponent(rangeEnd.toISOString())}&limit=200`
      )
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    const blocks = feed.body.time_blocks as any[];
    expect(blocks.some((b) => b.taskId === t1)).toBe(true);
    expect(blocks.some((b) => b.taskId === t2)).toBe(true);
  });
});
