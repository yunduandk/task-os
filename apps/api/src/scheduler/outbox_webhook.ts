import { and, asc, eq, gt, lte, sql } from 'drizzle-orm';

import { outboxConsumers, outboxEvents, webhookSubscriptions } from '../db/schema.js';
import { dispatchWebhookForOutboxEvent } from '../domain/webhook_dispatch.js';
import { incCounter, setGauge } from '../obs/metrics.js';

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

// Lock key for webhooks (different from push)
const WEBHOOK_LOCK_KEY = BigInt('709977215553232200');

export function startOutboxWebhookWorker(opts: {
  db: any;
  intervalMs?: number;
  batchSize?: number;
  log?: (obj: any, msg: string) => void;
}) {
  const intervalMs = Math.max(1_000, Number(opts.intervalMs ?? 5_000));
  const batchSize = Math.max(1, Math.min(500, Number(opts.batchSize ?? 100)));

  let stopped = false;
  let running = false;

  async function ensureCursorRow(workspaceId: string) {
    const [row] = await opts.db
      .select()
      .from(outboxConsumers)
      .where(and(eq(outboxConsumers.workspaceId, workspaceId), eq(outboxConsumers.consumer, 'webhook')))
      .limit(1);
    if (row) return row;
    const [ins] = await opts.db
      .insert(outboxConsumers)
      .values({ workspaceId, consumer: 'webhook', cursor: 0, attempts: 0, nextAttemptAt: new Date(), lastError: null, updatedAt: new Date() })
      .onConflictDoNothing()
      .returning();
    return ins ?? row ?? { workspaceId, consumer: 'webhook', cursor: 0, attempts: 0, nextAttemptAt: new Date(), lastError: null, updatedAt: new Date() };
  }

  async function runOnce() {
    if (stopped || running) return;
    running = true;
    try {
      const locked = await tryAdvisoryLock(opts.db, WEBHOOK_LOCK_KEY);
      if (!locked) return;

      try {
        // Only process workspaces that have at least one enabled webhook subscription
        const wsRows = await opts.db
          .select({ workspaceId: webhookSubscriptions.workspaceId })
          .from(webhookSubscriptions)
          .where(eq(webhookSubscriptions.enabled, true))
          .groupBy(webhookSubscriptions.workspaceId)
          .limit(200);

        const now = new Date();

        for (const w of wsRows as any[]) {
          const workspaceId = w.workspaceId as string;
          const cursorRow: any = await ensureCursorRow(workspaceId);
          if (cursorRow.nextAttemptAt && new Date(cursorRow.nextAttemptAt).getTime() > now.getTime()) continue;

          const cursor = Number(cursorRow.cursor ?? 0);
          // Process all events (not just specific types) - webhooks can subscribe to any
          const events = await opts.db
            .select()
            .from(outboxEvents)
            .where(and(eq(outboxEvents.workspaceId, workspaceId), gt(outboxEvents.id, cursor)))
            .orderBy(asc(outboxEvents.id))
            .limit(batchSize);

          if (!events.length) continue;

          let lastId = cursor;
          try {
            for (const ev of events as any[]) {
              await dispatchWebhookForOutboxEvent({
                db: opts.db,
                workspaceId,
                outboxEventId: ev.id,
                eventType: ev.eventType,
                payload: ev.payload
              });
              lastId = Number(ev.id);
            }

            await opts.db
              .update(outboxConsumers)
              .set({ cursor: lastId, attempts: 0, lastError: null, nextAttemptAt: now, updatedAt: now })
              .where(and(eq(outboxConsumers.workspaceId, workspaceId), eq(outboxConsumers.consumer, 'webhook')));

            incCounter('task_os_outbox_processed_total', { consumer: 'webhook' }, events.length);
            setGauge('task_os_outbox_webhook_cursor', lastId);
            if (opts.log) opts.log({ workspace_id: workspaceId, processed: events.length, cursor: lastId }, 'outbox.webhook.processed');
          } catch (e: any) {
            const attempts = Number(cursorRow.attempts ?? 0) + 1;
            const next = new Date(Date.now() + backoffMs(attempts));
            await opts.db
              .update(outboxConsumers)
              .set({ attempts, lastError: String(e?.message ?? e), nextAttemptAt: next, updatedAt: now })
              .where(and(eq(outboxConsumers.workspaceId, workspaceId), eq(outboxConsumers.consumer, 'webhook')));
            incCounter('task_os_outbox_errors_total', { consumer: 'webhook' }, 1);
            if (opts.log) opts.log({ workspace_id: workspaceId, err: String(e?.message ?? e), attempts }, 'outbox.webhook.error');
          }
        }
      } finally {
        await advisoryUnlock(opts.db, WEBHOOK_LOCK_KEY);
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
