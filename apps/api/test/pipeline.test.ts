import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { Client } from 'pg';

import { createDb } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrator.js';
import { buildApp } from '../src/app.js';
import { sha256Hex } from '../src/http/auth.js';
import {
  authTokens,
  auditEvents,
  lists,
  users,
  workspaceMembers,
  workspaces,
  approvals,
  outboxEvents,
  tasks,
  reminders,
  taskInstanceOverrides,
  workspaceNotificationSettings
} from '../src/db/schema.js';
import { and, eq, isNull } from 'drizzle-orm';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(here, '..', 'drizzle');

describe('ChangeSet pipeline (integration)', () => {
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
  let testDbUrl: string;
  let adminClient: Client | null = null;

  beforeAll(async () => {
    // Avoid testcontainers: rely on local Postgres (docker-compose) so tests work offline.
    // Connect to the maintenance DB to create a fresh database per run.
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

    const ws = (
      await db!.insert(workspaces).values({ name: 't', createdAt: new Date() }).returning()
    )[0]!;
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
      // Terminate any remaining connections then drop the db.
      await adminClient.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`,
        [testDbName]
      );
      await adminClient.query(`DROP DATABASE IF EXISTS ${testDbName}`);
      await adminClient.end();
    }
  }, 120_000);

  it('REQUIRE_APPROVAL does not change data before approval', async () => {
    // create task
    const proposeCreate = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'c1',
        operations: [{ type: 'task.create', task: { listId, title: 'A' } }]
      })
      .expect(201);

    const csCreateId = proposeCreate.body.changeset.id;
    await request(baseUrl)
      .post(`/changesets/${csCreateId}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [task] = await db!
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.title, 'A')))
      .limit(1);
    expect(task).toBeTruthy();

    // delete requires approval
    const proposeDelete = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'd1',
        operations: [{ type: 'task.soft_delete', taskId: task!.id, expectedVersion: task!.version }]
      })
      .expect(201);

    const csDelete = proposeDelete.body.changeset;
    expect(csDelete.policyDecision).toBe('REQUIRE_APPROVAL');

    // still not deleted
    const [still] = await db!
      .select()
      .from(tasks)
      .where(eq(tasks.id, task!.id))
      .limit(1);
    expect(still?.deletedAt).toBeNull();

    // approval exists
    const [appr] = await db!
      .select()
      .from(approvals)
      .where(eq(approvals.changesetId, csDelete.id))
      .limit(1);
    expect(appr?.decision).toBe('pending');

    // approve then apply
    await request(baseUrl)
      .post(`/approvals/${appr!.id}/approve`)
      .set('authorization', `Bearer ${token}`)
      .send({ reason: 'ok' })
      .expect(200);

    await request(baseUrl)
      .post(`/changesets/${csDelete.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [after] = await db!
      .select()
      .from(tasks)
      .where(eq(tasks.id, task!.id))
      .limit(1);
    expect(after?.deletedAt).toBeTruthy();
  });

  it('GET /projects aliases lists (MVP)', async () => {
    const res = await request(baseUrl)
      .get('/projects')
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    expect(Array.isArray(res.body.projects)).toBe(true);
    expect(res.body.projects.some((p: any) => p.id === listId)).toBe(true);
  });

  it('task.hard_delete removes row and dependent records after approval', async () => {
    // Create a task.
    const proposeCreate = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'hd_c1',
        operations: [{ type: 'task.create', task: { listId, title: 'HD' } }]
      })
      .expect(201);

    const csCreateId = proposeCreate.body.changeset.id;
    await request(baseUrl)
      .post(`/changesets/${csCreateId}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [task] = await db!
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.title, 'HD')))
      .limit(1);
    expect(task).toBeTruthy();

    // Add a reminder (composite FK) and an instance override (composite FK).
    const remindAt = new Date(Date.now() + 60_000).toISOString();
    const occAt = new Date(Date.now()).toISOString();

    const proposeDeps = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'hd_deps1',
        operations: [
          { type: 'reminder.create', taskId: task!.id, kind: 'absolute', remindAt },
          { type: 'task.instance.override', taskId: task!.id, occurrenceAt: occAt, patch: { title: 'override' } }
        ]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${proposeDeps.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const remBefore = await db!
      .select()
      .from(reminders)
      .where(and(eq(reminders.workspaceId, workspaceId), eq(reminders.taskId, task!.id)));
    expect(remBefore.length).toBeGreaterThan(0);

    // Hard delete requires approval.
    const proposeHardDelete = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'hd_d1',
        operations: [{ type: 'task.hard_delete', taskId: task!.id, expectedVersion: task!.version }]
      })
      .expect(201);

    const csDelete = proposeHardDelete.body.changeset;
    expect(csDelete.policyDecision).toBe('REQUIRE_APPROVAL');

    const [appr] = await db!
      .select()
      .from(approvals)
      .where(eq(approvals.changesetId, csDelete.id))
      .limit(1);
    expect(appr?.decision).toBe('pending');

    await request(baseUrl)
      .post(`/approvals/${appr!.id}/approve`)
      .set('authorization', `Bearer ${token}`)
      .send({ reason: 'hard delete' })
      .expect(200);

    await request(baseUrl)
      .post(`/changesets/${csDelete.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [after] = await db!
      .select()
      .from(tasks)
      .where(eq(tasks.id, task!.id))
      .limit(1);
    expect(after).toBeUndefined();

    const remAfter = await db!
      .select()
      .from(reminders)
      .where(and(eq(reminders.workspaceId, workspaceId), eq(reminders.taskId, task!.id)));
    expect(remAfter.length).toBe(0);

    const ovAfter = await db!
      .select()
      .from(taskInstanceOverrides)
      .where(and(eq(taskInstanceOverrides.workspaceId, workspaceId), eq(taskInstanceOverrides.taskId, task!.id)));
    expect(ovAfter.length).toBe(0);

    // Ensure audit exists.
    const aud = await db!
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.workspaceId, workspaceId), eq(auditEvents.eventType, 'task.hard_deleted')))
      .limit(50);
    expect(aud.some((e: any) => e.resourceId === task!.id)).toBe(true);
  });

  it('apply is idempotent (no duplicate changeset.applied events)', async () => {
    const propose = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'c2',
        operations: [{ type: 'task.create', task: { listId, title: 'B' } }]
      })
      .expect(201);

    const csId = propose.body.changeset.id;

    await request(baseUrl)
      .post(`/changesets/${csId}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    await request(baseUrl)
      .post(`/changesets/${csId}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const appliedEvents = await db!
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.workspaceId, workspaceId), eq(outboxEvents.eventType, 'changeset.applied')));

    // There can be more than 1 across tests, but the changeset should appear once.
    const byCs = appliedEvents.filter((e: any) => (e.payload as any)?.changeset_id === csId);
    expect(byCs.length).toBe(1);
  });

  it('apply is blocked when approval is pending', async () => {
    // create task
    const proposeCreate = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'c_block',
        operations: [{ type: 'task.create', task: { listId, title: 'BlockMe' } }]
      })
      .expect(201);

    const csCreateId = proposeCreate.body.changeset.id;
    await request(baseUrl)
      .post(`/changesets/${csCreateId}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [task] = await db!
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.title, 'BlockMe')))
      .limit(1);
    expect(task).toBeTruthy();

    // delete requires approval
    const proposeDelete = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'd_block',
        operations: [{ type: 'task.soft_delete', taskId: task!.id, expectedVersion: task!.version }]
      })
      .expect(201);

    const csDelete = proposeDelete.body.changeset;
    expect(csDelete.policyDecision).toBe('REQUIRE_APPROVAL');

    const applyRes = await request(baseUrl)
      .post(`/changesets/${csDelete.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(409);

    expect(applyRes.body?.error?.code).toBe('REQUIRES_APPROVAL');

    // still not deleted
    const [still] = await db!
      .select()
      .from(tasks)
      .where(eq(tasks.id, task!.id))
      .limit(1);
    expect(still?.deletedAt).toBeNull();
  });

  it('events + audit can reconstruct a changeset-level timeline', async () => {
    const propose = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'timeline_1',
        operations: [{ type: 'task.create', task: { listId, title: 'Timeline' } }]
      })
      .expect(201);

    const csId = propose.body.changeset.id as string;

    await request(baseUrl)
      .post(`/changesets/${csId}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const outbox = await db!
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.workspaceId, workspaceId))
      .orderBy(outboxEvents.id);

    const proposed = outbox.find((e: any) => e.eventType === 'changeset.proposed' && (e.payload as any)?.changeset?.id === csId);
    const applied = outbox.find((e: any) => e.eventType === 'changeset.applied' && (e.payload as any)?.changeset_id === csId);
    const taskCreated = outbox.find((e: any) => e.eventType === 'task.created' && (e.payload as any)?.changeset_id === csId);

    expect(proposed).toBeTruthy();
    expect(applied).toBeTruthy();
    expect(taskCreated).toBeTruthy();

    // Audits are the source of truth for what changed.
    const audits = await db!
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.workspaceId, workspaceId), eq(auditEvents.changesetId, csId)));

    expect(audits.length).toBeGreaterThanOrEqual(1);
    expect(audits.some((a: any) => a.eventType === 'task.created' && a.resourceType === 'task')).toBe(true);
    expect(audits.every((a: any) => a.actorId === userId && a.actorType === 'human')).toBe(true);
  });

  it('recurrence instances expand and instance overrides are applied', async () => {
    const due = new Date();
    due.setHours(18, 0, 0, 0);
    const dueIso = due.toISOString();
    const tzid = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

    const propose = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'rr1',
        operations: [
          {
            type: 'task.create',
            task: {
              listId,
              title: 'Recurring',
              dueAt: dueIso,
              rrule: 'FREQ=DAILY;INTERVAL=1',
              rruleTzid: tzid
            }
          }
        ]
      })
      .expect(201);

    const csId = propose.body.changeset.id as string;
    await request(baseUrl)
      .post(`/changesets/${csId}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [task] = await db!
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.title, 'Recurring')))
      .limit(1);
    expect(task?.rrule).toBeTruthy();

    const to = new Date(due.getTime() + 36 * 3600 * 1000);
    const instRes = await request(baseUrl)
      .get(`/task-instances?from=${encodeURIComponent(dueIso)}&to=${encodeURIComponent(to.toISOString())}&limit=10`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    const instances = instRes.body.instances as any[];
    expect(instances.length).toBeGreaterThanOrEqual(2);
    expect(instances[0].taskId).toBe(task!.id);

    const second = instances[1];
    const proposeDone = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'rr2',
        operations: [{ type: 'task.instance.set_status', taskId: task!.id, occurrenceAt: second.dueAt, status: 'done' }]
      })
      .expect(201);

    const csDone = proposeDone.body.changeset.id as string;
    await request(baseUrl)
      .post(`/changesets/${csDone}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const instRes2 = await request(baseUrl)
      .get(`/task-instances?from=${encodeURIComponent(dueIso)}&to=${encodeURIComponent(to.toISOString())}&limit=10`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    const instances2 = instRes2.body.instances as any[];
    const matched = instances2.find((x) => x.taskId === task!.id && x.dueAt === second.dueAt);
    expect(matched?.status).toBe('done');

    const outbox = await db!
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.workspaceId, workspaceId), eq(outboxEvents.eventType, 'task.instance.updated')));
    expect(outbox.length).toBeGreaterThanOrEqual(1);
  });

  it('RRULE exceptions: override this occurrence and modify future (split recurrence)', async () => {
    const due = new Date();
    due.setHours(18, 0, 0, 0);
    const dueIso = due.toISOString();
    const tzid = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

    const propose = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'rr_exc_1',
        operations: [
          {
            type: 'task.create',
            task: {
              listId,
              title: 'RecurringExc',
              dueAt: dueIso,
              rrule: 'FREQ=DAILY;INTERVAL=1',
              rruleTzid: tzid
            }
          }
        ]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${propose.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [task] = await db!
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.title, 'RecurringExc')))
      .limit(1);
    expect(task?.rrule).toBeTruthy();

    const to = new Date(due.getTime() + 36 * 3600 * 1000);
    const instRes = await request(baseUrl)
      .get(`/task-instances?from=${encodeURIComponent(dueIso)}&to=${encodeURIComponent(to.toISOString())}&limit=10`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    const instances = instRes.body.instances as any[];
    expect(instances.length).toBeGreaterThanOrEqual(2);

    const second = instances[1];

    // "Only modify this" (title override)
    const proposeOv = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'rr_exc_2',
        operations: [{ type: 'task.instance.override', taskId: task!.id, occurrenceAt: second.dueAt, patch: { title: 'SecondOnly' } }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${proposeOv.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const instRes2 = await request(baseUrl)
      .get(`/task-instances?from=${encodeURIComponent(dueIso)}&to=${encodeURIComponent(to.toISOString())}&limit=10`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    const instances2 = instRes2.body.instances as any[];
    const changed = instances2.find((x) => x.taskId === task!.id && x.dueAt === second.dueAt);
    expect(changed?.title).toBe('SecondOnly');

    // "Modify future" (split recurrence at second occurrence)
    const proposeSplit = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'rr_exc_3',
        operations: [{ type: 'task.recurrence.modify_future', taskId: task!.id, fromOccurrenceAt: second.dueAt, patch: { title: 'FutureTitle' } }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${proposeSplit.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [oldAfter] = await db!
      .select()
      .from(tasks)
      .where(eq(tasks.id, task!.id))
      .limit(1);
    expect(String(oldAfter?.rrule ?? '')).toContain('UNTIL=');

    const [futureTask] = await db!
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.title, 'FutureTitle')))
      .limit(1);
    expect(futureTask).toBeTruthy();
    expect(futureTask?.rrule).toBeTruthy();
  });

  it('reminders tick creates notifications with dedupe and ack works', async () => {
    // create task
    const proposeCreate = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'rem_c1',
        operations: [{ type: 'task.create', task: { listId, title: 'RemTask' } }]
      })
      .expect(201);

    const csCreateId = proposeCreate.body.changeset.id;
    await request(baseUrl)
      .post(`/changesets/${csCreateId}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [task] = await db!
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.title, 'RemTask')))
      .limit(1);
    expect(task).toBeTruthy();

    const remindAt = new Date(Date.now() - 60 * 1000).toISOString();

    const proposeRem = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'rem_c2',
        operations: [{ type: 'reminder.create', taskId: task!.id, kind: 'absolute', remindAt }]
      })
      .expect(201);

    const csRemId = proposeRem.body.changeset.id;
    await request(baseUrl)
      .post(`/changesets/${csRemId}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const tick1 = await request(baseUrl)
      .post('/reminders/tick?limit=50')
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);
    expect(tick1.body.processed).toBeGreaterThanOrEqual(1);

    const tick2 = await request(baseUrl)
      .post('/reminders/tick?limit=50')
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);
    expect(tick2.body.created_notifications).toBe(0);

    const notifList = await request(baseUrl)
      .get('/notifications?status=pending&limit=50')
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    const notifs = notifList.body.notifications as any[];
    expect(notifs.length).toBeGreaterThanOrEqual(1);

    const n = notifs[0];
    const proposeAck = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'rem_c3',
        operations: [{ type: 'notification.ack', notificationId: n.id }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${proposeAck.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const notifList2 = await request(baseUrl)
      .get('/notifications?status=acked&limit=50')
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    const acked = (notifList2.body.notifications as any[]).find((x) => x.id === n.id);
    expect(acked?.status).toBe('acked');

    // Reminder is marked acked (linked via dedupeKey).
    const [rem] = await db!
      .select()
      .from(reminders)
      .where(and(eq(reminders.workspaceId, workspaceId), eq(reminders.dedupeKey, n.dedupeKey)))
      .limit(1);
    expect(rem?.status).toBe('acked');
  });

  it('relative_due reminders follow dueAt changes', async () => {
    // create task with dueAt
    const due1 = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const proposeCreate = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'rel_1',
        operations: [{ type: 'task.create', task: { listId, title: 'RelTask', dueAt: due1.toISOString() } }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${proposeCreate.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [task] = await db!
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.title, 'RelTask')))
      .limit(1);
    expect(task).toBeTruthy();

    // create relative reminder (30m before due)
    const proposeRem = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'rel_2',
        operations: [{ type: 'reminder.create', taskId: task!.id, kind: 'relative_due', offsetMinutes: 30, tzid: 'UTC' }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${proposeRem.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [r1] = await db!
      .select()
      .from(reminders)
      .where(and(eq(reminders.workspaceId, workspaceId), eq(reminders.taskId, task!.id), eq(reminders.kind, 'relative_due')))
      .limit(1);
    expect(r1).toBeTruthy();
    const expected1 = new Date(due1.getTime() - 30 * 60 * 1000).toISOString();
    expect(new Date(r1!.remindAt as any).toISOString()).toBe(expected1);

    // update dueAt => reminder should reschedule
    const due2 = new Date(Date.now() + 4 * 60 * 60 * 1000);
    const proposeUpdate = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'rel_3',
        operations: [{ type: 'task.update', taskId: task!.id, expectedVersion: task!.version, patch: { dueAt: due2.toISOString() } }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${proposeUpdate.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [r2] = await db!
      .select()
      .from(reminders)
      .where(eq(reminders.id, r1!.id))
      .limit(1);
    expect(r2?.status).toBe('scheduled');
    const expected2 = new Date(due2.getTime() - 30 * 60 * 1000).toISOString();
    expect(new Date(r2!.remindAt as any).toISOString()).toBe(expected2);

    // clear dueAt => reminder should cancel
    const [taskAfter] = await db!.select().from(tasks).where(eq(tasks.id, task!.id)).limit(1);
    const proposeClear = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'rel_4',
        operations: [{ type: 'task.update', taskId: task!.id, expectedVersion: taskAfter!.version, patch: { dueAt: null } }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${proposeClear.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [r3] = await db!.select().from(reminders).where(eq(reminders.id, r1!.id)).limit(1);
    expect(r3?.status).toBe('canceled');
  });

  it('task links can be added and removed via semantic ops', async () => {
    const proposeCreate = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'link_1',
        operations: [{ type: 'task.create', task: { listId, title: 'LinkTask' } }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${proposeCreate.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [task] = await db!
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.title, 'LinkTask')))
      .limit(1);
    expect(task).toBeTruthy();

    const proposeAdd = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'link_2',
        operations: [{ type: 'task.link.add', taskId: task!.id, link: { url: 'https://example.com', title: 'Example' } }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${proposeAdd.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const list1 = await request(baseUrl)
      .get(`/task-links?task_id=${encodeURIComponent(task!.id)}&limit=50`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    expect(Array.isArray(list1.body.links)).toBe(true);
    expect(list1.body.links.length).toBe(1);
    expect(list1.body.links[0].url).toBe('https://example.com');

    const linkId = list1.body.links[0].id as string;
    expect(linkId).toBeTruthy();

    const proposeRemove = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'link_3',
        operations: [{ type: 'task.link.remove', linkId }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${proposeRemove.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const list2 = await request(baseUrl)
      .get(`/task-links?task_id=${encodeURIComponent(task!.id)}&limit=50`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    expect(list2.body.links.length).toBe(0);
  });

  it('notification settings (DND) suppress reminders tick without marking as sent', async () => {
    // create task
    const proposeCreate = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'ns_c1',
        operations: [{ type: 'task.create', task: { listId, title: 'DndTask' } }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${proposeCreate.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [task] = await db!
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.title, 'DndTask')))
      .limit(1);
    expect(task).toBeTruthy();

    const remindAt = new Date(Date.now() - 60 * 1000).toISOString();
    const proposeRem = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'ns_c2',
        operations: [{ type: 'reminder.create', taskId: task!.id, kind: 'absolute', remindAt }]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${proposeRem.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const now = new Date();
    const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
    const dndStartMin = (mins + 1439) % 1440; // 1 minute before now
    const dndEndMin = (mins + 1) % 1440; // 1 minute after now

    const proposeSettings = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'ns_c3',
        operations: [
          {
            type: 'notification_settings.update',
            patch: { dndEnabled: true, dndStartMin, dndEndMin, tzid: 'UTC', remindersEnabled: true }
          }
        ]
      })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${proposeSettings.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [settings] = await db!
      .select()
      .from(workspaceNotificationSettings)
      .where(eq(workspaceNotificationSettings.workspaceId, workspaceId))
      .limit(1);
    expect(settings?.dndEnabled).toBe(true);

    const tick = await request(baseUrl)
      .post('/reminders/tick?limit=50')
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);
    expect(tick.body.processed).toBeGreaterThanOrEqual(1);
    expect(tick.body.created_notifications).toBe(0);
    expect(tick.body.suppressed).toBeGreaterThanOrEqual(1);

    const [rem] = await db!
      .select()
      .from(reminders)
      .where(and(eq(reminders.workspaceId, workspaceId), eq(reminders.taskId, task!.id)))
      .limit(1);
    expect(rem?.status).toBe('scheduled');
  });

  it('reminder.retry transitions dead -> scheduled', async () => {
    // Seed a dead reminder directly.
    const [task] = await db!
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), isNull(tasks.deletedAt)))
      .limit(1);
    expect(task).toBeTruthy();

    const [dead] = await db!
      .insert(reminders)
      .values({
        workspaceId,
        taskId: task!.id,
        kind: 'absolute',
        remindAt: new Date(),
        offsetMinutes: null,
        tzid: null,
        status: 'dead',
        dedupeKey: `test_dead_${Math.random().toString(16).slice(2)}`,
        attempts: 5,
        nextAttemptAt: new Date(),
        lastError: 'boom',
        createdAt: new Date(),
        updatedAt: new Date()
      } as any)
      .returning();

    const proposeRetry = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({ idempotency_key: 'retry_1', operations: [{ type: 'reminder.retry', reminderId: dead!.id }] })
      .expect(201);

    await request(baseUrl)
      .post(`/changesets/${proposeRetry.body.changeset.id}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [after] = await db!
      .select()
      .from(reminders)
      .where(eq(reminders.id, dead!.id))
      .limit(1);
    expect(after?.status).toBe('scheduled');
    expect(after?.attempts).toBe(0);
    expect(after?.lastError).toBeNull();
  });

  it('optimistic concurrency conflict returns structured error', async () => {
    const propose = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'c3',
        operations: [{ type: 'task.create', task: { listId, title: 'C' } }]
      })
      .expect(201);

    const csId = propose.body.changeset.id;
    await request(baseUrl)
      .post(`/changesets/${csId}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const [task] = await db!
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.title, 'C')))
      .limit(1);

    const proposeUpdate = await request(baseUrl)
      .post('/changesets:propose')
      .set('authorization', `Bearer ${token}`)
      .send({
        idempotency_key: 'u1',
        operations: [
          { type: 'task.update', taskId: task!.id, expectedVersion: 9999, patch: { title: 'C2' } }
        ]
      })
      .expect(201);

    const updId = proposeUpdate.body.changeset.id;

    const res = await request(baseUrl)
      .post(`/changesets/${updId}/apply`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(409);

    expect(res.body?.error?.code).toBe('CONFLICT');
    expect(res.body?.error?.details?.expected).toBe(9999);
  });
});
