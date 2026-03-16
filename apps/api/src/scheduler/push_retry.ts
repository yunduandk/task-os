import { and, eq, lte, sql } from 'drizzle-orm';

import { pushDeliveries, pushDevices, outboxEvents } from '../db/schema.js';
import type { PushProvider } from '../push/provider.js';
import { dispatchPushForNotifications } from '../domain/push_dispatch.js';
import { incCounter } from '../obs/metrics.js';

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
  return Math.min(60 * 60_000, Math.pow(2, n) * 1000);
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

export function startPushRetryScheduler(opts: {
  db: any;
  provider: PushProvider;
  intervalMs?: number;
  limit?: number;
  log?: (obj: any, msg: string) => void;
}) {
  const intervalMs = Math.max(5_000, Number(opts.intervalMs ?? 30_000));
  const limit = Math.max(1, Math.min(500, Number(opts.limit ?? 100)));

  const lockKey = BigInt('709977215553232200');
  let stopped = false;
  let running = false;

  async function runOnce() {
    if (stopped || running) return;
    running = true;
    try {
      const locked = await tryAdvisoryLock(opts.db, lockKey);
      if (!locked) return;
      try {
        const now = new Date();
        // Only retry failed deliveries for this provider; device must still be enabled.
        const rows = await opts.db
          .select({
            delivery: pushDeliveries,
            device: pushDevices
          })
          .from(pushDeliveries)
          .innerJoin(pushDevices, eq(pushDevices.id, pushDeliveries.deviceId))
          .where(
            and(
              eq(pushDeliveries.status, 'failed'),
              eq(pushDeliveries.provider, opts.provider.name),
              eq(pushDevices.enabled, true),
              lte(pushDeliveries.nextAttemptAt, now)
            )
          )
          .limit(limit);

        let retried = 0;
        let dead = 0;

        for (const r of rows as any[]) {
          const d = r.delivery;
          const attempts = Number(d.attempts ?? 0) + 1;
          if (attempts >= 5) {
            await opts.db
              .update(pushDeliveries)
              .set({ status: 'dead', attempts, updatedAt: now })
              .where(and(eq(pushDeliveries.workspaceId, d.workspaceId), eq(pushDeliveries.id, d.id)));

            await opts.db.insert(outboxEvents).values({
              workspaceId: d.workspaceId,
              eventType: 'push.delivery.dead_letter',
              aggregateType: 'push_delivery',
              aggregateId: d.id,
              payload: { push_delivery_id: d.id, notification_id: d.notificationId, device_id: d.deviceId, provider: d.provider, attempts }
            });

            dead += 1;
            incCounter('task_os_push_deliveries_dead_total', { provider: opts.provider.name }, 1);
            continue;
          }

          // Re-dispatch by notification id; dispatch is idempotent and updates push_deliveries.
          await dispatchPushForNotifications({
            db: opts.db,
            actor: systemActor(d.workspaceId),
            provider: opts.provider,
            notificationIds: [d.notificationId]
          });

          // If it remains failed, schedule next attempt; if it succeeded, dispatch updates it.
          const [cur] = await opts.db
            .select({ status: pushDeliveries.status, lastError: pushDeliveries.lastError })
            .from(pushDeliveries)
            .where(and(eq(pushDeliveries.workspaceId, d.workspaceId), eq(pushDeliveries.id, d.id)))
            .limit(1);
          if (cur && cur.status === 'failed') {
            const next = new Date(Date.now() + backoffMs(attempts));
            await opts.db
              .update(pushDeliveries)
              .set({ attempts, nextAttemptAt: next, updatedAt: now })
              .where(and(eq(pushDeliveries.workspaceId, d.workspaceId), eq(pushDeliveries.id, d.id)));
          }

          retried += 1;
        }

        if (opts.log && (retried || dead)) {
          opts.log({ retried, dead, provider: opts.provider.name }, 'scheduler.push_retry');
        }
        if (retried) incCounter('task_os_push_retry_total', { provider: opts.provider.name }, retried);
      } finally {
        await advisoryUnlock(opts.db, lockKey);
      }
    } catch (e: any) {
      if (opts.log) opts.log({ err: String(e?.message ?? e) }, 'scheduler.push_retry.error');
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
