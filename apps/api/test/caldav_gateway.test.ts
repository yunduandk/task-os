import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { Client } from 'pg';

import { createDb } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrator.js';
import { buildApp } from '../src/app.js';
import { sha256Hex } from '../src/http/auth.js';
import { authTokens, lists, tasks, users, workspaceMembers, workspaces } from '../src/db/schema.js';
import { and, eq } from 'drizzle-orm';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(here, '..', 'drizzle');

describe('CalDAV gateway (integration)', () => {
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

    token = `caldav_${Math.random().toString(16).slice(2)}`;
    await db!.insert(authTokens).values({
      workspaceId,
      actorType: 'integration',
      actorId: userId,
      tokenHash: sha256Hex(token),
      scopes: ['read', 'write']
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

  it('creates and updates a VTODO via PUT with ETag/If-Match', async () => {
    const uid = 'client-uid-1';
    const ics1 =
      'BEGIN:VCALENDAR\r\n' +
      'VERSION:2.0\r\n' +
      'PRODID:-//Test//EN\r\n' +
      'BEGIN:VTODO\r\n' +
      `UID:${uid}\r\n` +
      'SUMMARY:Hello\r\n' +
      'DUE:20260209T120000Z\r\n' +
      'STATUS:NEEDS-ACTION\r\n' +
      'END:VTODO\r\n' +
      'END:VCALENDAR\r\n';

    const created = await request(baseUrl)
      .put(`/caldav/tasks/${encodeURIComponent(uid)}.ics`)
      .set('authorization', `Bearer ${token}`)
      .set('content-type', 'text/calendar')
      .send(ics1)
      .expect(201);

    const etag1 = created.headers['etag'];
    expect(typeof etag1).toBe('string');
    expect(String(etag1)).toContain('taskos:');

    const row1 = (
      await db!
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.workspaceId, workspaceId),
            eq(tasks.sourceType, 'integration'),
            eq(tasks.sourceRef, uid)
          )
        )
        .limit(1)
    )[0] as any;
    expect(row1).toBeTruthy();
    expect(row1.listId).toBe(listId);
    expect(row1.title).toBe('Hello');

    const got = await request(baseUrl)
      .get(`/caldav/tasks/${encodeURIComponent(uid)}.ics`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    expect(got.headers['etag']).toBe(etag1);
    expect(String(got.text)).toContain(`UID:${uid}`);
    expect(String(got.text)).toContain('SUMMARY:Hello');

    const ics2 =
      'BEGIN:VCALENDAR\r\n' +
      'VERSION:2.0\r\n' +
      'PRODID:-//Test//EN\r\n' +
      'BEGIN:VTODO\r\n' +
      `UID:${uid}\r\n` +
      'SUMMARY:Hello 2\r\n' +
      'DUE:20260210T120000Z\r\n' +
      'STATUS:IN-PROCESS\r\n' +
      'END:VTODO\r\n' +
      'END:VCALENDAR\r\n';

    const updated = await request(baseUrl)
      .put(`/caldav/tasks/${encodeURIComponent(uid)}.ics`)
      .set('authorization', `Bearer ${token}`)
      .set('content-type', 'text/calendar')
      .set('if-match', String(etag1))
      .send(ics2)
      .expect(204);

    const etag2 = updated.headers['etag'];
    expect(typeof etag2).toBe('string');
    expect(etag2).not.toBe(etag1);

    const got2 = await request(baseUrl)
      .get(`/caldav/tasks/${encodeURIComponent(uid)}.ics`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    expect(got2.headers['etag']).toBe(etag2);
    expect(String(got2.text)).toContain('SUMMARY:Hello 2');
    expect(String(got2.text)).toContain('STATUS:IN-PROCESS');

    await request(baseUrl)
      .put(`/caldav/tasks/${encodeURIComponent(uid)}.ics`)
      .set('authorization', `Bearer ${token}`)
      .set('content-type', 'text/calendar')
      .send(ics2)
      .expect(428);

    await request(baseUrl)
      .put(`/caldav/tasks/${encodeURIComponent(uid)}.ics`)
      .set('authorization', `Bearer ${token}`)
      .set('content-type', 'text/calendar')
      .set('if-match', '"not-the-etag"')
      .send(ics2)
      .expect(412);
  });

  it('supports PROPFIND discovery for common CalDAV clients', async () => {
    const res = await fetch(`${baseUrl}/caldav/`, {
      method: 'PROPFIND',
      headers: { authorization: `Bearer ${token}`, depth: '1' }
    });
    expect(res.status).toBe(207);
    const body = await res.text();
    expect(body).toContain('/caldav/tasks/');
    expect(body).toContain('/caldav/principal/');

    const res2 = await fetch(`${baseUrl}/caldav/tasks/`, {
      method: 'PROPFIND',
      headers: { authorization: `Bearer ${token}`, depth: '1' }
    });
    expect(res2.status).toBe(207);
    const body2 = await res2.text();
    expect(body2).toContain('<D:getetag>');
  });

  it('supports REPORT calendar-multiget (best-effort) with calendar-data', async () => {
    const xml =
      `<?xml version="1.0" encoding="utf-8"?>` +
      `<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">` +
      `<D:prop><D:getetag/><C:calendar-data/></D:prop>` +
      `<D:href>/caldav/tasks/client-uid-1.ics</D:href>` +
      `</C:calendar-multiget>`;

    const res = await fetch(`${baseUrl}/caldav/tasks/`, {
      method: 'REPORT',
      headers: {
        authorization: `Bearer ${token}`,
        depth: '1',
        'content-type': 'application/xml'
      },
      body: xml
    });

    expect(res.status).toBe(207);
    const body = await res.text();
    expect(body).toContain('<C:calendar-data>');
    expect(body).toContain('BEGIN:VCALENDAR');
    expect(body).toContain('UID:client-uid-1');
  });
});
