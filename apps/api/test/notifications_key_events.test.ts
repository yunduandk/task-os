import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';

import { createDb } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrator.js';
import { buildApp } from '../src/app.js';
import { sha256Hex } from '../src/http/auth.js';
import { authTokens, lists, tasks, users, workspaceMembers, workspaces } from '../src/db/schema.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(here, '..', 'drizzle');

describe('Key event notifications (integration)', () => {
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
  let adminClient: Client | null = null;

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
    workspaceId = ws.id;

    const user = (await db!.insert(users).values({ email: 'u@example.com', displayName: 'u', createdAt: new Date() }).returning())[0]!;
    userId = user.id;
    await db!.insert(workspaceMembers).values({ workspaceId, userId, role: 'boss', createdAt: new Date() });
    const user2 = (await db!.insert(users).values({ email: 'u2@example.com', displayName: 'u2', createdAt: new Date() }).returning())[0]!;
    userId2 = user2.id;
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

  it('creates notifications for approval.created and approval decision', async () => {
    // Create a task.
    const taskId = randomUUID();
    const cs1 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({ idempotency_key: 'n1', operations: [{ type: 'task.create', task: { id: taskId, listId, title: 'N', status: 'todo' } }] })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${cs1.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [task] = await db!.select().from(tasks).where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.id, taskId))).limit(1);
    expect(task).toBeTruthy();

    // Soft delete requires approval.
    const cs2 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'n2',
        operations: [{ type: 'task.soft_delete', taskId: taskId, expectedVersion: task!.version }]
      })
      .expect(201);
    expect(cs2.body.changeset.policyDecision).toBe('REQUIRE_APPROVAL');

    // Approve -> should create a decision notification.
    const appr = await request(baseUrl)
      .get('/approvals?decision=pending')
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    expect(appr.body.approvals.length).toBe(1);
    const approvalId = appr.body.approvals[0].approval.id;

    await request(baseUrl)
      .post(`/approvals/${approvalId}/approve`)
      .set('authorization', `Bearer ${token}`)
      .send({ reason: 'ok' })
      .expect(200);

    const notif2 = await request(baseUrl)
      .get('/notifications?limit=50')
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    expect((notif2.body.notifications ?? []).some((n: any) => n.type === 'approval_decision' && n.payload?.decision === 'approved')).toBe(true);
  });

  it('creates a notification when an agent run is finished as failed', async () => {
    const run = await request(baseUrl)
      .post('/agent-runs')
      .set('authorization', `Bearer ${token}`)
      .send({ input_summary: 'x', plan: {} })
      .expect(201);

    const runId = run.body.agent_run.id as string;

    await request(baseUrl)
      .post(`/agent-runs/${encodeURIComponent(runId)}/finish`)
      .set('authorization', `Bearer ${token}`)
      .send({ status: 'failed', error: { message: 'boom' } })
      .expect(200);

    const notif = await request(baseUrl)
      .get('/notifications?limit=50')
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    expect((notif.body.notifications ?? []).some((n: any) => n.type === 'agent_run_failed' && n.resourceId === runId)).toBe(true);
  });

  it('isolates notifications by recipient_user_id', async () => {
    const r1: any = await db!.execute(sql`
      insert into notifications (workspace_id, type, resource_type, resource_id, payload, status, dedupe_key)
      values (${workspaceId}, 'sync_failure', 'workspace', ${workspaceId}, ${JSON.stringify({ errors: 1, recipient_user_id: userId })}::jsonb, 'pending', ${`it.recipient:${randomUUID()}`})
      returning id
    `);
    const r2: any = await db!.execute(sql`
      insert into notifications (workspace_id, type, resource_type, resource_id, payload, status, dedupe_key)
      values (${workspaceId}, 'sync_failure', 'workspace', ${workspaceId}, ${JSON.stringify({ errors: 2, recipient_user_id: userId2 })}::jsonb, 'pending', ${`it.recipient:${randomUUID()}`})
      returning id
    `);
    const n1 = { id: r1.rows[0].id };
    const n2 = { id: r2.rows[0].id };

    const mine = await request(baseUrl).get('/notifications?limit=50').set('authorization', `Bearer ${token}`).expect(200);
    expect((mine.body.notifications ?? []).some((n: any) => n.id === n1.id)).toBe(true);
    expect((mine.body.notifications ?? []).some((n: any) => n.id === n2.id)).toBe(false);

    const other = await request(baseUrl).get('/notifications?limit=50').set('authorization', `Bearer ${token2}`).expect(200);
    expect((other.body.notifications ?? []).some((n: any) => n.id === n2.id)).toBe(true);
    expect((other.body.notifications ?? []).some((n: any) => n.id === n1.id)).toBe(false);
  });
});
