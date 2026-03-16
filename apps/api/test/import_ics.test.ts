import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { Client } from 'pg';

import { createDb } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrator.js';
import { buildApp } from '../src/app.js';
import { sha256Hex } from '../src/http/auth.js';
import { and, eq } from 'drizzle-orm';
import { authTokens, lists, tasks, users, workspaceMembers, workspaces } from '../src/db/schema.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(here, '..', 'drizzle');

describe('Import ICS (integration)', () => {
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

    await db!
      .insert(workspaceMembers)
      .values({ workspaceId, userId, role: 'boss', createdAt: new Date() });

    const list = (
      await db!
        .insert(lists)
        .values({
          workspaceId,
          name: 'Inbox',
          sortOrder: 0,
          createdAt: new Date(),
          updatedAt: new Date()
        })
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

  it('parses VTODO and produces create/update operations through the changeset pipeline', async () => {
    const uid = 'ext-uid-1';
    const ics1 = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Test//EN',
      'BEGIN:VTODO',
      `UID:${uid}`,
      'SUMMARY:Imported A',
      'DESCRIPTION:Hello',
      'STATUS:NEEDS-ACTION',
      'DUE:20260214T000000Z',
      'CATEGORIES:tag1,tag2',
      'PRIORITY:1',
      'END:VTODO',
      'END:VCALENDAR',
      ''
    ].join('\r\n');

    const propose1 = await request(baseUrl)
      .post('/import/ics:propose')
      .set('authorization', `Bearer ${token}`)
      .send({ idempotency_key: 'ics_import_1', list_id: listId, ics: ics1 })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${propose1.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const rows1 = await db!
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.sourceType, 'integration'), eq(tasks.sourceRef, uid)));

    expect(rows1.length).toBe(1);
    expect(rows1[0]!.title).toBe('Imported A');

    const ics2 = ics1.replace('SUMMARY:Imported A', 'SUMMARY:Imported B').replace('STATUS:NEEDS-ACTION', 'STATUS:COMPLETED');

    const propose2 = await request(baseUrl)
      .post('/import/ics:propose')
      .set('authorization', `Bearer ${token}`)
      .send({ idempotency_key: 'ics_import_2', list_id: listId, ics: ics2 })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${propose2.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const rows2 = await db!
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.sourceType, 'integration'), eq(tasks.sourceRef, uid)));

    expect(rows2.length).toBe(1);
    expect(rows2[0]!.title).toBe('Imported B');
    expect(rows2[0]!.status).toBe('done');
  });
});
