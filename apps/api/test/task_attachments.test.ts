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
import { authTokens, lists, users, workspaceMembers, workspaces } from '../src/db/schema.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(here, '..', 'drizzle');

describe('Task attachments (integration)', () => {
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

  it('adds/removes attachments via ChangeSet and lists them via GET /task-attachments', async () => {
    const taskId = randomUUID();

    const cs1 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'att_1',
        operations: [{ type: 'task.create', task: { id: taskId, listId, title: 'A', status: 'todo' } }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${cs1.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const cs2 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'att_2',
        operations: [
          {
            type: 'task.attachment.add',
            taskId,
            attachment: { url: 'https://example.com/a.png', title: 'a', contentType: 'image/png', bytes: 123 }
          }
        ]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${cs2.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const list1 = await request(baseUrl)
      .get(`/task-attachments?task_id=${encodeURIComponent(taskId)}&limit=50`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    expect(Array.isArray(list1.body.attachments)).toBe(true);
    expect(list1.body.attachments.length).toBe(1);
    expect(list1.body.attachments[0].url).toBe('https://example.com/a.png');

    const attachmentId = list1.body.attachments[0].id;
    const cs3 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({ idempotency_key: 'att_3', operations: [{ type: 'task.attachment.remove', attachmentId }] })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${cs3.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const list2 = await request(baseUrl)
      .get(`/task-attachments?task_id=${encodeURIComponent(taskId)}&limit=50`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    expect(list2.body.attachments.length).toBe(0);
  });

  it('includes task_attachments in export/json', async () => {
    const taskId = randomUUID();

    const cs1 = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'att_exp_1',
        operations: [
          { type: 'task.create', task: { id: taskId, listId, title: 'B', status: 'todo' } },
          { type: 'task.attachment.add', taskId, attachment: { url: 'https://example.com/b.pdf', title: 'b' } }
        ]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${cs1.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const exp = await request(baseUrl)
      .get('/export/json')
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    expect(Array.isArray(exp.body.task_attachments)).toBe(true);
    expect(exp.body.task_attachments.some((a: any) => a.taskId === taskId && a.url === 'https://example.com/b.pdf')).toBe(true);
  });
});
