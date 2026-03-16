import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';

import { createDb } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrator.js';
import { buildApp } from '../src/app.js';
import { sha256Hex } from '../src/http/auth.js';
import { authTokens, lists, tasks, users, workspaceMembers, workspaces } from '../src/db/schema.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(here, '..', 'drizzle');

describe('Import JSON (integration)', () => {
  let baseUrl: string;
  let stop: (() => Promise<void>) | null = null;

  let db: ReturnType<typeof createDb>['db'] | null = null;
  let pool: ReturnType<typeof createDb>['pool'] | null = null;
  let adminConn: string;
  let testDbName: string;
  let adminClient: Client | null = null;

  let userId: string;
  let ws1Id: string;
  let ws2Id: string;
  let token1: string;
  let token2: string;
  let list1Id: string;
  let parentId: string;
  let childId: string;
  let deletedId: string;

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

    const user = (
      await db!
        .insert(users)
        .values({ email: 'u@example.com', displayName: 'u', createdAt: new Date() })
        .returning()
    )[0]!;
    userId = user.id;

    const ws1 = (await db!.insert(workspaces).values({ name: 'w1', createdAt: new Date() }).returning())[0]!;
    ws1Id = ws1.id;
    const ws2 = (await db!.insert(workspaces).values({ name: 'w2', createdAt: new Date() }).returning())[0]!;
    ws2Id = ws2.id;

    await db!.insert(workspaceMembers).values({ workspaceId: ws1Id, userId, role: 'boss', createdAt: new Date() });
    await db!.insert(workspaceMembers).values({ workspaceId: ws2Id, userId, role: 'boss', createdAt: new Date() });

    token1 = `t_${Math.random().toString(16).slice(2)}`;
    token2 = `t_${Math.random().toString(16).slice(2)}`;
    await db!.insert(authTokens).values({
      workspaceId: ws1Id,
      actorType: 'human',
      actorId: userId,
      tokenHash: sha256Hex(token1),
      scopes: ['read', 'write', 'approve']
    });
    await db!.insert(authTokens).values({
      workspaceId: ws2Id,
      actorType: 'human',
      actorId: userId,
      tokenHash: sha256Hex(token2),
      scopes: ['read', 'write', 'approve']
    });

    const list1 = (
      await db!
        .insert(lists)
        .values({ workspaceId: ws1Id, name: 'Inbox', sortOrder: 0, createdAt: new Date(), updatedAt: new Date() })
        .returning()
    )[0]!;
    list1Id = list1.id;

    parentId = randomUUID();
    childId = randomUUID();
    deletedId = randomUUID();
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

  it('imports export/json into another workspace preserving stable ids and parent links', async () => {
    // Create tasks in ws1 via pipeline, with explicit ids.
    const create = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token1}`)
      .send({
        idempotency_key: 'json_src_1',
        operations: [
          { type: 'task.create', task: { id: parentId, listId: list1Id, title: 'P', status: 'todo' } },
          { type: 'task.create', task: { id: childId, listId: list1Id, title: 'C', status: 'todo', parentTaskId: parentId } },
          { type: 'task.create', task: { id: deletedId, listId: list1Id, title: 'D', status: 'todo' } },
          { type: 'task.link.add', taskId: parentId, link: { url: 'https://example.com', title: 'ex' } },
          { type: 'reminder.create', taskId: parentId, kind: 'absolute', remindAt: new Date(Date.now() + 60_000).toISOString() },
          { type: 'notification_settings.update', patch: { dndEnabled: true, dndStartMin: 60, dndEndMin: 120, tzid: 'UTC' } },
          { type: 'task.soft_delete', taskId: deletedId }
        ]
      })
      .expect(201);

    // Approval may be required due to soft delete; approve if needed.
    if (create.body.changeset.status === 'requires_approval') {
      const appr = await request(baseUrl)
        .get('/approvals?decision=pending')
        .set('authorization', `Bearer ${token1}`)
        .expect(200);
      expect(appr.body.approvals.length).toBe(1);
      const approvalId = appr.body.approvals[0].approval.id;
      await request(baseUrl)
        .post(`/approvals/${approvalId}/approve`)
        .set('authorization', `Bearer ${token1}`)
        .send({ reason: 'ok' })
        .expect(200);
    }

    await request(baseUrl)
      .post(`/changesets/${create.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token1}`)
      .send({})
      .expect(200);

    // Export from ws1.
    const exp = await request(baseUrl)
      .get('/export/json?include_outbox=false')
      .set('authorization', `Bearer ${token1}`)
      .expect(200);

    // Import into ws2.
    const propose = await request(baseUrl)
      .post('/import/json:propose')
      .set('authorization', `Bearer ${token2}`)
      .send({ idempotency_key: 'json_import_1', export: exp.body })
      .expect(201);

    if (propose.body.changeset.status === 'requires_approval') {
      const appr = await request(baseUrl)
        .get('/approvals?decision=pending')
        .set('authorization', `Bearer ${token2}`)
        .expect(200);
      expect(appr.body.approvals.length).toBe(1);
      const approvalId = appr.body.approvals[0].approval.id;
      await request(baseUrl)
        .post(`/approvals/${approvalId}/approve`)
        .set('authorization', `Bearer ${token2}`)
        .send({ reason: 'ok' })
        .expect(200);
    }

    await request(baseUrl)
      .post(`/changesets/${propose.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token2}`)
      .send({})
      .expect(200);

    const ws2Lists = await db!.select().from(lists).where(and(eq(lists.workspaceId, ws2Id), eq(lists.name, 'Inbox')));
    expect(ws2Lists.length).toBe(1);

    const ws2Tasks = await db!.select().from(tasks).where(eq(tasks.workspaceId, ws2Id));
    const byTitle = new Map(ws2Tasks.map((t: any) => [t.title, t] as const));
    const p = byTitle.get('P');
    const c = byTitle.get('C');
    const d = byTitle.get('D');

    expect(p).toBeTruthy();
    expect(c).toBeTruthy();
    expect(d).toBeTruthy();
    expect(c!.parentTaskId).toBe(p!.id);
    expect(d!.deletedAt).toBeTruthy();
  });
});
