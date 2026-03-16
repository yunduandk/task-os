import { and, eq, lte, sql } from 'drizzle-orm';

import { reminders } from '../db/schema.js';
import { tickRemindersForWorkspace } from '../domain/reminders_tick.js';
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

export function startReminderScheduler(opts: {
  db: any;
  intervalMs?: number;
  workspaceLimit?: number;
  remindersLimitPerWorkspace?: number;
  log?: (obj: any, msg: string) => void;
}) {
  const intervalMs = Math.max(2_000, Number(opts.intervalMs ?? 15_000));
  const workspaceLimit = Math.max(1, Number(opts.workspaceLimit ?? 20));
  const remindersLimit = Math.max(1, Number(opts.remindersLimitPerWorkspace ?? 50));

  const lockKey = BigInt('709977215553232198'); // stable, arbitrary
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
        const ws = await opts.db
          .select({ workspaceId: reminders.workspaceId })
          .from(reminders)
          .where(and(eq(reminders.status, 'scheduled'), lte(reminders.nextAttemptAt, now)))
          .groupBy(reminders.workspaceId)
          .limit(workspaceLimit);

        for (const row of ws as any[]) {
          const actor = systemActor(row.workspaceId);
          const t = await tickRemindersForWorkspace({
            db: opts.db,
            actor,
            limit: remindersLimit,
            now
          });

          if (t.processed) {
            incCounter('task_os_reminders_tick_processed_total', { workspace_id: actor.workspaceId }, t.processed);
          }
          if (t.createdNotificationIds.length) {
            incCounter('task_os_notifications_created_total', { workspace_id: actor.workspaceId, source: 'reminder_tick' }, t.createdNotificationIds.length);
          }

          if (opts.log && (t.processed || t.createdNotificationIds.length || t.suppressed)) {
            opts.log(
              {
                workspace_id: actor.workspaceId,
                processed: t.processed,
                created: t.createdNotificationIds.length,
                suppressed: t.suppressed
              },
              'scheduler.reminders.tick'
            );
          }
        }
      } finally {
        await advisoryUnlock(opts.db, lockKey);
      }
    } catch (e: any) {
      if (opts.log) opts.log({ err: String(e?.message ?? e) }, 'scheduler.reminders.error');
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
