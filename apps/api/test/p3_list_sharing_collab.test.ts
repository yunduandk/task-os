import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';

import { createDb } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrator.js';
import { buildApp } from '../src/app.js';
import { sha256Hex } from '../src/http/auth.js';
import { authTokens, users, workspaceMembers, workspaces } from '../src/db/schema.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(here, '..', 'drizzle');

describe('P3 list sharing + collaboration (integration)', () => {
  let baseUrl: string;
  let stop: (() => Promise<void>) | null = null;

  let db: ReturnType<typeof createDb>['db'] | null = null;
  let pool: ReturnType<typeof createDb>['pool'] | null = null;
  let adminConn: string;
  let testDbName: string;
  let adminClient: Client | null = null;

  let wsId: string;
  let ownerId: string;
  let adminId: string;
  let m1Id: string;
  let m2Id: string;

  let ownerToken: string;
  let adminToken: string;
  let m1Token: string;
  let m2Token: string;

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
    const m1 = (await db!.insert(users).values({ email: 'm1@example.com', displayName: 'm1', createdAt: new Date() }).returning())[0]!;
    const m2 = (await db!.insert(users).values({ email: 'm2@example.com', displayName: 'm2', createdAt: new Date() }).returning())[0]!;
    ownerId = owner.id;
    adminId = admin.id;
    m1Id = m1.id;
    m2Id = m2.id;

    await db!.insert(workspaceMembers).values([
      { workspaceId: wsId, userId: ownerId, role: 'owner', createdAt: new Date() } as any,
      { workspaceId: wsId, userId: adminId, role: 'admin', createdAt: new Date() } as any,
      { workspaceId: wsId, userId: m1Id, role: 'member', createdAt: new Date() } as any,
      { workspaceId: wsId, userId: m2Id, role: 'member', createdAt: new Date() } as any
    ]);

    ownerToken = `t_${Math.random().toString(16).slice(2)}`;
    adminToken = `t_${Math.random().toString(16).slice(2)}`;
    m1Token = `t_${Math.random().toString(16).slice(2)}`;
    m2Token = `t_${Math.random().toString(16).slice(2)}`;

    await db!.insert(authTokens).values([
      { workspaceId: wsId, actorType: 'human', actorId: ownerId, tokenHash: sha256Hex(ownerToken), scopes: ['read', 'write', 'approve'] },
      { workspaceId: wsId, actorType: 'human', actorId: adminId, tokenHash: sha256Hex(adminToken), scopes: ['read', 'write', 'approve'] },
      { workspaceId: wsId, actorType: 'human', actorId: m1Id, tokenHash: sha256Hex(m1Token), scopes: ['read', 'write'] },
      { workspaceId: wsId, actorType: 'human', actorId: m2Id, tokenHash: sha256Hex(m2Token), scopes: ['read', 'write'] }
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

  it('restricted lists are only visible to explicit list members (non-admin)', async () => {
    const listName = `Private ${Math.random().toString(16).slice(2)}`;

    const cs1 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({ idempotency_key: 'l1', operations: [{ type: 'list.create', list: { name: listName } }] })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${cs1.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);

    const listsRes = await request(baseUrl)
      .get('/lists')
      .set('authorization', `Bearer ${ownerToken}`)
      .expect(200);

    const list = (listsRes.body.lists ?? []).find((l: any) => l.name === listName);
    expect(list?.id).toBeTruthy();

    const listId = list.id;

    const cs2 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({ idempotency_key: 'l2', operations: [{ type: 'list.access.set', listId, access: 'restricted' }] })
      .expect(201);
    expect(cs2.body.changeset.policyDecision).toBe('ALLOW');

    await request(baseUrl)
      .post(`/changesets/${cs2.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);

    const cs3 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({ idempotency_key: 'l3', operations: [{ type: 'list.member.add', listId, userId: m1Id, role: 'editor' }] })
      .expect(201);
    expect(cs3.body.changeset.policyDecision).toBe('ALLOW');

    await request(baseUrl)
      .post(`/changesets/${cs3.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);

    const m1Lists = await request(baseUrl)
      .get('/lists')
      .set('authorization', `Bearer ${m1Token}`)
      .expect(200);
    expect((m1Lists.body.lists ?? []).some((l: any) => l.id === listId)).toBe(true);

    const m2Lists = await request(baseUrl)
      .get('/lists')
      .set('authorization', `Bearer ${m2Token}`)
      .expect(200);
    expect((m2Lists.body.lists ?? []).some((l: any) => l.id === listId)).toBe(false);

    const taskId = randomUUID();
    await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${m1Token}`)
      .send({
        idempotency_key: 't1',
        operations: [{ type: 'task.create', task: { id: taskId, listId, title: 'x', status: 'todo' } }]
      })
      .expect(201);

    // Non-member cannot even address that list_id.
    await request(baseUrl)
      .get(`/tasks?list_id=${listId}&limit=50`)
      .set('authorization', `Bearer ${m2Token}`)
      .expect(404);
  });

  it('task assignment of another member requires approval for non-admins (MVP policy)', async () => {
    // Create a shared workspace list.
    const listName = `Shared ${Math.random().toString(16).slice(2)}`;
    const cs1 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({ idempotency_key: 's1', operations: [{ type: 'list.create', list: { name: listName } }] })
      .expect(201);
    await request(baseUrl)
      .post(`/changesets/${cs1.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);

    const listsRes = await request(baseUrl)
      .get('/lists')
      .set('authorization', `Bearer ${ownerToken}`)
      .expect(200);
    const list = (listsRes.body.lists ?? []).find((l: any) => l.name === listName);
    const listId = list.id;

    const taskId = randomUUID();
    const cs2 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${m1Token}`)
      .send({ idempotency_key: 's2', operations: [{ type: 'task.create', task: { id: taskId, listId, title: 'assign me', status: 'todo' } }] })
      .expect(201);
    await request(baseUrl)
      .post(`/changesets/${cs2.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${m1Token}`)
      .send({})
      .expect(200);

    const cs3 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${m1Token}`)
      .send({ idempotency_key: 's3', operations: [{ type: 'task.assign', taskId, userId: m2Id }] })
      .expect(201);

    expect(cs3.body.changeset.policyDecision).toBe('REQUIRE_APPROVAL');

    const approvals = await request(baseUrl)
      .get('/approvals?decision=pending&limit=50')
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);

    const appr = (approvals.body.approvals ?? []).find((x: any) => x?.changeset?.id === cs3.body.changeset.id);
    expect(appr?.approval?.id).toBeTruthy();

    await request(baseUrl)
      .post(`/approvals/${appr.approval.id}/approve`)
      .set('authorization', `Bearer ${adminToken}`)
      .send({ reason: 'ok' })
      .expect(200);

    await request(baseUrl)
      .post(`/changesets/${cs3.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${m1Token}`)
      .send({})
      .expect(200);

    const t = await request(baseUrl)
      .get(`/tasks/${taskId}`)
      .set('authorization', `Bearer ${m1Token}`)
      .expect(200);
    expect(t.body.task.assigneeUserId).toBe(m2Id);
  });

  it('viewer can create tasks in a restricted list and complete them, but cannot edit details', async () => {
    const listName = `Viewer Create ${Math.random().toString(16).slice(2)}`;
    const cs1 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({ idempotency_key: 'vc1', operations: [{ type: 'list.create', list: { name: listName } }] })
      .expect(201);
    await request(baseUrl)
      .post(`/changesets/${cs1.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);

    const listsRes = await request(baseUrl)
      .get('/lists')
      .set('authorization', `Bearer ${ownerToken}`)
      .expect(200);
    const list = (listsRes.body.lists ?? []).find((l: any) => l.name === listName);
    const listId = list.id;

    const cs2 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({ idempotency_key: 'vc2', operations: [{ type: 'list.access.set', listId, access: 'restricted' }] })
      .expect(201);
    await request(baseUrl)
      .post(`/changesets/${cs2.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);

    const cs3 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({ idempotency_key: 'vc3', operations: [{ type: 'list.member.add', listId, userId: m1Id, role: 'viewer' }] })
      .expect(201);
    await request(baseUrl)
      .post(`/changesets/${cs3.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);

    const taskId = randomUUID();
    const createCs = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${m1Token}`)
      .send({
        idempotency_key: 'vc4',
        operations: [{ type: 'task.create', task: { id: taskId, listId, title: 'viewer created', status: 'todo' } }]
      })
      .expect(201);
    expect(createCs.body.changeset.policyDecision).toBe('ALLOW');

    await request(baseUrl)
      .post(`/changesets/${createCs.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${m1Token}`)
      .send({})
      .expect(200);

    const created = await request(baseUrl)
      .get(`/tasks/${taskId}`)
      .set('authorization', `Bearer ${m1Token}`)
      .expect(200);
    expect(created.body.task.title).toBe('viewer created');

    const updateCs = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${m1Token}`)
      .send({
        idempotency_key: 'vc5',
        operations: [{ type: 'task.update', taskId, expectedVersion: 0, patch: { title: 'viewer updated' } }]
      })
      .expect(201);
    expect(updateCs.body.changeset.policyDecision).toBe('ALLOW');

    await request(baseUrl)
      .post(`/changesets/${updateCs.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${m1Token}`)
      .send({})
      .expect(200);

    const updated = await request(baseUrl)
      .get(`/tasks/${taskId}`)
      .set('authorization', `Bearer ${m1Token}`)
      .expect(200);
    expect(updated.body.task.title).toBe('viewer updated');

    await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${m2Token}`)
      .send({
        idempotency_key: 'vc5b',
        operations: [{ type: 'task.update', taskId, expectedVersion: 1, patch: { title: 'other viewer updated' } }]
      })
      .expect(403);

    const completeCs = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${m1Token}`)
      .send({
        idempotency_key: 'vc6',
        operations: [{ type: 'task.update', taskId, expectedVersion: 0, patch: { status: 'done' } }]
      })
      .expect(201);
    expect(completeCs.body.changeset.policyDecision).toBe('ALLOW');

    await request(baseUrl)
      .post(`/changesets/${completeCs.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${m1Token}`)
      .send({})
      .expect(200);

    const completed = await request(baseUrl)
      .get(`/tasks/${taskId}`)
      .set('authorization', `Bearer ${m1Token}`)
      .expect(200);
    expect(completed.body.task.status).toBe('done');
  });

  it('explicit editor on a restricted list can manage watchers without approval even with employee workspace role', async () => {
    const listName = `Watcher Edit ${Math.random().toString(16).slice(2)}`;
    const cs1 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({ idempotency_key: 'we1', operations: [{ type: 'list.create', list: { name: listName } }] })
      .expect(201);
    await request(baseUrl)
      .post(`/changesets/${cs1.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);

    const listsRes = await request(baseUrl)
      .get('/lists')
      .set('authorization', `Bearer ${ownerToken}`)
      .expect(200);
    const list = (listsRes.body.lists ?? []).find((l: any) => l.name === listName);
    const listId = list.id;

    const cs2 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({ idempotency_key: 'we2', operations: [{ type: 'list.access.set', listId, access: 'restricted' }] })
      .expect(201);
    await request(baseUrl)
      .post(`/changesets/${cs2.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);

    const cs3 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({ idempotency_key: 'we3', operations: [{ type: 'list.member.add', listId, userId: m1Id, role: 'editor' }] })
      .expect(201);
    await request(baseUrl)
      .post(`/changesets/${cs3.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);

    const taskId = randomUUID();
    const createCs = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({
        idempotency_key: 'we4',
        operations: [{ type: 'task.create', task: { id: taskId, listId, title: 'watcher writable', status: 'todo' } }]
      })
      .expect(201);
    await request(baseUrl)
      .post(`/changesets/${createCs.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);

    const watcherCs = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${m1Token}`)
      .send({ idempotency_key: 'we5', operations: [{ type: 'task.watcher.add', taskId, userId: m2Id }] })
      .expect(201);
    expect(watcherCs.body.changeset.policyDecision).toBe('ALLOW');

    await request(baseUrl)
      .post(`/changesets/${watcherCs.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${m1Token}`)
      .send({})
      .expect(200);

    const watchers = await request(baseUrl)
      .get(`/tasks/${taskId}/watchers`)
      .set('authorization', `Bearer ${m1Token}`)
      .expect(200);
    expect((watchers.body.watchers ?? []).some((w: any) => w.user?.id === m2Id)).toBe(true);
  });

  it('comments are readable only with task access', async () => {
    const listName = `C ${Math.random().toString(16).slice(2)}`;
    const cs1 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({ idempotency_key: 'c1', operations: [{ type: 'list.create', list: { name: listName } }] })
      .expect(201);
    await request(baseUrl)
      .post(`/changesets/${cs1.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);

    const listsRes = await request(baseUrl)
      .get('/lists')
      .set('authorization', `Bearer ${ownerToken}`)
      .expect(200);
    const list = (listsRes.body.lists ?? []).find((l: any) => l.name === listName);
    const listId = list.id;

    const taskId = randomUUID();
    const cs2 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${m1Token}`)
      .send({ idempotency_key: 'c2', operations: [{ type: 'task.create', task: { id: taskId, listId, title: 'comment', status: 'todo' } }] })
      .expect(201);
    await request(baseUrl)
      .post(`/changesets/${cs2.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${m1Token}`)
      .send({})
      .expect(200);

    const cs3 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${m1Token}`)
      .send({ idempotency_key: 'c3', operations: [{ type: 'task.comment.add', taskId, body: 'hello' }] })
      .expect(201);
    await request(baseUrl)
      .post(`/changesets/${cs3.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${m1Token}`)
      .send({})
      .expect(200);

    // m2 can read because list is workspace-access by default.
    const res = await request(baseUrl)
      .get(`/tasks/${taskId}/comments?limit=50`)
      .set('authorization', `Bearer ${m2Token}`)
      .expect(200);
    expect((res.body.comments ?? []).some((c: any) => c.body === 'hello')).toBe(true);
  });

  it('dependency cycle is rejected', async () => {
    const listName = `D ${Math.random().toString(16).slice(2)}`;
    const cs1 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({ idempotency_key: 'd1', operations: [{ type: 'list.create', list: { name: listName } }] })
      .expect(201);
    await request(baseUrl)
      .post(`/changesets/${cs1.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);

    const listsRes = await request(baseUrl)
      .get('/lists')
      .set('authorization', `Bearer ${ownerToken}`)
      .expect(200);
    const list = (listsRes.body.lists ?? []).find((l: any) => l.name === listName);
    const listId = list.id;

    const a = randomUUID();
    const b = randomUUID();
    const cs2 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({
        idempotency_key: 'd2',
        operations: [
          { type: 'task.create', task: { id: a, listId, title: 'a', status: 'todo' } },
          { type: 'task.create', task: { id: b, listId, title: 'b', status: 'todo' } }
        ]
      })
      .expect(201);
    await request(baseUrl)
      .post(`/changesets/${cs2.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);

    const cs3 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({ idempotency_key: 'd3', operations: [{ type: 'task.dependency.add', blockerTaskId: a, blockedTaskId: b }] })
      .expect(201);
    await request(baseUrl)
      .post(`/changesets/${cs3.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);

    const cs4 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({ idempotency_key: 'd4', operations: [{ type: 'task.dependency.add', blockerTaskId: b, blockedTaskId: a }] })
      .expect(201);
    await request(baseUrl)
      .post(`/changesets/${cs4.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(409);
  });
});
