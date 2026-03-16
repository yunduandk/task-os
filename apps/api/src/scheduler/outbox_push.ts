import { and, asc, eq, gt, lte, sql } from 'drizzle-orm';

import { outboxConsumers, outboxEvents, pushDevices } from '../db/schema.js';
import type { PushProvider } from '../push/provider.js';
import { dispatchPushForNotifications } from '../domain/push_dispatch.js';
import { incCounter, setGauge } from '../obs/metrics.js';

const SYSTEM_ACTOR_ID = '00000000-0000-0000-0000-000000000000';

function systemActor(workspaceId: string) {
  return {
    workspaceId,
    actorType: 'system' as const,
    actorId: SYSTEM_ACTOR_ID,
    scopes: ['read', 'write', 'approve']
  };
}

function backoffMs(attempts: number) {
  const n = Math.max(0, Math.min(10, attempts));
  return Math.min(60_000, Math.pow(2, n) * 500);
}

async function tryAdvisoryLock(db: any, key: bigint): Promise<boolean> {
  const res = await db.execute(sql`select pg_try_advisory_lock(${key}) as locked`);
  const row = (res as any)?.rows?.[0] ?? (Array.isArray(res) ? res[0] : null);
  return Boolean(row?.locked);
}

async function advisoryUnlock(db: any, key: bigint): Promise<void> {
  try {
    await db.execute(sql`select pg_advisory_unlock(${key})`);
  } catch {
    // ignore
  }
}

export function startOutboxPushWorker(opts: {
  db: any;
  provider: PushProvider;
  intervalMs?: number;
  batchSize?: number;
  log?: (obj: any, msg: string) => void;
}) {
  const intervalMs = Math.max(1_000, Number(opts.intervalMs ?? 2_000));
  const batchSize = Math.max(1, Math.min(500, Number(opts.batchSize ?? 100)));

  // Different lock key from reminders scheduler.
  const lockKey = BigInt('709977215553232199');

  let stopped = false;
  let running = false;

  async function ensureCursorRow(workspaceId: string) {
    const [row] = await opts.db
      .select()
      .from(outboxConsumers)
      .where(and(eq(outboxConsumers.workspaceId, workspaceId), eq(outboxConsumers.consumer, 'push')))
      .limit(1);
    if (row) return row;
    const [ins] = await opts.db
      .insert(outboxConsumers)
      .values({ workspaceId, consumer: 'push', cursor: 0, attempts: 0, nextAttemptAt: new Date(), lastError: null, updatedAt: new Date() })
      .onConflictDoNothing()
      .returning();
    return ins ?? row ?? { workspaceId, consumer: 'push', cursor: 0, attempts: 0, nextAttemptAt: new Date(), lastError: null, updatedAt: new Date() };
  }

  async function runOnce() {
    if (stopped || running) return;
    running = true;
    try {
      const locked = await tryAdvisoryLock(opts.db, lockKey);
      if (!locked) return;

      try {
        // Only process workspaces that have at least one enabled device for this provider.
        const wsRows = await opts.db
          .select({ workspaceId: pushDevices.workspaceId })
          .from(pushDevices)
          .where(and(eq(pushDevices.enabled, true), eq(pushDevices.provider, opts.provider.name)))
          .groupBy(pushDevices.workspaceId)
          .limit(200);

        const now = new Date();

        for (const w of wsRows as any[]) {
          const workspaceId = w.workspaceId as string;
          const cursorRow: any = await ensureCursorRow(workspaceId);
          if (cursorRow.nextAttemptAt && new Date(cursorRow.nextAttemptAt).getTime() > now.getTime()) continue;

          const cursor = Number(cursorRow.cursor ?? 0);
          const events = await opts.db
            .select()
            .from(outboxEvents)
            .where(and(eq(outboxEvents.workspaceId, workspaceId), gt(outboxEvents.id, cursor), eq(outboxEvents.eventType, 'notification.created')))
            .orderBy(asc(outboxEvents.id))
            .limit(batchSize);

          if (!events.length) continue;

          let lastId = cursor;
          try {
            for (const ev of events as any[]) {
              const notifId = String(ev.aggregateId);
              await dispatchPushForNotifications({
                db: opts.db,
                actor: systemActor(workspaceId),
                provider: opts.provider,
                notificationIds: [notifId]
              });
              lastId = Number(ev.id);
            }

            await opts.db
              .update(outboxConsumers)
              .set({ cursor: lastId, attempts: 0, lastError: null, nextAttemptAt: now, updatedAt: now })
              .where(and(eq(outboxConsumers.workspaceId, workspaceId), eq(outboxConsumers.consumer, 'push')));

            incCounter('task_os_outbox_processed_total', { consumer: 'push', event_type: 'notification.created' }, events.length);
            setGauge('task_os_outbox_push_cursor', lastId);
            if (opts.log) opts.log({ workspace_id: workspaceId, processed: events.length, cursor: lastId }, 'outbox.push.processed');
          } catch (e: any) {
            const attempts = Number(cursorRow.attempts ?? 0) + 1;
            const next = new Date(Date.now() + backoffMs(attempts));
            await opts.db
              .update(outboxConsumers)
              .set({ attempts, lastError: String(e?.message ?? e), nextAttemptAt: next, updatedAt: now })
              .where(and(eq(outboxConsumers.workspaceId, workspaceId), eq(outboxConsumers.consumer, 'push')));
            incCounter('task_os_outbox_errors_total', { consumer: 'push' }, 1);
            if (opts.log) opts.log({ workspace_id: workspaceId, err: String(e?.message ?? e), attempts }, 'outbox.push.error');
          }
        }
      } finally {
        await advisoryUnlock(opts.db, lockKey);
      }
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => {
    runOnce().catch(() => {});
  }, intervalMs);

  runOnce().catch(() => {});

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
