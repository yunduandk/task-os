import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createHmac } from 'node:crypto';
import { webhookSubscriptions, webhookDeliveries, outboxEvents } from '../db/schema.js';
import { incCounter } from '../obs/metrics.js';

function clamp(n: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, n));
}

function backoffMs(attempts: number): number {
  const n = Math.max(0, Math.min(10, attempts));
  return Math.min(60 * 60_000, Math.pow(2, n) * 1000);
}

export interface WebhookPayload {
  id: string;
  eventType: string;
  timestamp: string;
  data: unknown;
}

function computeSignature(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

export async function dispatchWebhookForOutboxEvent(opts: {
  db: any;
  workspaceId: string;
  outboxEventId: number;
  eventType: string;
  payload: unknown;
}): Promise<{ attempted: number; sent: number; failed: number }> {
  const { db, workspaceId, outboxEventId, eventType, payload } = opts;

  // Find matching subscriptions
  const subs = await db
    .select()
    .from(webhookSubscriptions)
    .where(
      and(
        eq(webhookSubscriptions.workspaceId, workspaceId),
        eq(webhookSubscriptions.enabled, true)
      )
    );

  if (!subs.length) return { attempted: 0, sent: 0, failed: 0 };

  // Filter by event type
  const matchingSubs = subs.filter((s: any) => {
    const eventTypes = s.eventTypes ?? [];
    return eventTypes.length === 0 || eventTypes.includes(eventType);
  });

  if (!matchingSubs.length) return { attempted: 0, sent: 0, failed: 0 };

  const webhookPayload: WebhookPayload = {
    id: crypto.randomUUID(),
    eventType,
    timestamp: new Date().toISOString(),
    data: payload
  };

  const body = JSON.stringify(webhookPayload);

  let attempted = 0;
  let sent = 0;
  let failed = 0;

  for (const sub of matchingSubs) {
    attempted += 1;
    const signature = computeSignature(sub.secret, body);

    // Create pending delivery record
    const [delivery] = await db
      .insert(webhookDeliveries)
      .values({
        workspaceId,
        subscriptionId: sub.id,
        outboxEventId,
        eventType,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: new Date()
      })
      .returning();

    try {
      const res = await fetch(sub.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': `sha256=${signature}`,
          'X-Webhook-Event': eventType,
          'X-Webhook-Delivery': delivery.id
        },
        body,
        signal: AbortSignal.timeout(10000) // 10s timeout
      });

      if (res.ok) {
        await db
          .update(webhookDeliveries)
          .set({
            status: 'delivered',
            deliveredAt: new Date(),
            finishedAt: new Date()
          })
          .where(eq(webhookDeliveries.id, delivery.id));
        sent += 1;
        incCounter('webhook_deliveries_sent', {}, 1);
      } else {
        const errorText = await res.text().catch(() => '');
        await db
          .update(webhookDeliveries)
          .set({
            status: 'failed',
            lastError: `HTTP ${res.status}: ${errorText.slice(0, 500)}`,
            attempts: 1,
            nextAttemptAt: new Date(Date.now() + backoffMs(1)),
            finishedAt: new Date()
          })
          .where(eq(webhookDeliveries.id, delivery.id));
        failed += 1;
        incCounter('webhook_deliveries_failed', {}, 1);
      }
    } catch (err: any) {
      await db
        .update(webhookDeliveries)
        .set({
          status: 'failed',
          lastError: err?.message ?? 'Unknown error',
          attempts: 1,
          nextAttemptAt: new Date(Date.now() + backoffMs(1)),
          finishedAt: new Date()
        })
        .where(eq(webhookDeliveries.id, delivery.id));
      failed += 1;
      incCounter('webhook_deliveries_failed', {}, 1);
    }
  }

  return { attempted, sent, failed };
}

export async function tickWebhookDeliveries(opts: {
  db: any;
  limit?: number;
}): Promise<{ processed: number; delivered: number; failed: number }> {
  const limit = clamp(opts.limit ?? 50, 1, 200);
  const now = new Date();

  // Find pending deliveries ready for retry
  const pending = await opts.db
    .select()
    .from(webhookDeliveries)
    .where(
      and(
        eq(webhookDeliveries.status, 'pending'),
        // nextAttemptAt <= now
        sql`${webhookDeliveries.nextAttemptAt} <= ${now}`
      )
    )
    .limit(limit);

  if (!pending.length) return { processed: 0, delivered: 0, failed: 0 };

  // Batch fetch subscriptions to avoid N+1
  const subscriptionIds = Array.from(new Set(pending.map((d: any) => d.subscriptionId))) as string[];
  const subRows = await opts.db
    .select()
    .from(webhookSubscriptions)
    .where(inArray(webhookSubscriptions.id, subscriptionIds));
  const subById = new Map<string, any>();
  for (const s of subRows) subById.set(s.id, s);

  // Batch fetch outbox events to avoid N+1
  const eventIds = Array.from(new Set(pending.filter((d: any) => d.outboxEventId).map((d: any) => d.outboxEventId))) as number[];
  const eventRows = eventIds.length
    ? await opts.db
        .select()
        .from(outboxEvents)
        .where(inArray(outboxEvents.id, eventIds))
    : [];
  const eventById = new Map<number, any>();
  for (const e of eventRows) eventById.set(e.id, e);

  let processed = 0;
  let delivered = 0;
  let failed = 0;

  for (const d of pending) {
    processed += 1;

    // Get subscription from pre-fetched map (no N+1)
    const sub = subById.get(d.subscriptionId);

    if (!sub || !sub.enabled) {
      await opts.db
        .update(webhookDeliveries)
        .set({ status: 'failed', lastError: 'Subscription not found or disabled', finishedAt: now })
        .where(eq(webhookDeliveries.id, d.id));
      failed += 1;
      continue;
    }

    // Get original outbox event from pre-fetched map (no N+1)
    const event = d.outboxEventId ? eventById.get(d.outboxEventId) : null;

    const payload = event?.payload ?? {};
    const webhookPayload: WebhookPayload = {
      id: d.id,
      eventType: d.eventType,
      timestamp: now.toISOString(),
      data: payload
    };

    const body = JSON.stringify(webhookPayload);
    const signature = computeSignature(sub.secret, body);
    const newAttempts = (d.attempts ?? 0) + 1;

    try {
      const res = await fetch(sub.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': `sha256=${signature}`,
          'X-Webhook-Event': d.eventType,
          'X-Webhook-Delivery': d.id
        },
        body,
        signal: AbortSignal.timeout(10000)
      });

      if (res.ok) {
        await opts.db
          .update(webhookDeliveries)
          .set({
            status: 'delivered',
            deliveredAt: now,
            finishedAt: now
          })
          .where(eq(webhookDeliveries.id, d.id));
        delivered += 1;
        incCounter('webhook_deliveries_sent', {}, 1);
      } else {
        const errorText = await res.text().catch(() => '');
        const maxAttempts = 5;

        if (newAttempts >= maxAttempts) {
          await opts.db
            .update(webhookDeliveries)
            .set({
              status: 'failed',
              lastError: `HTTP ${res.status}: ${errorText.slice(0, 500)}`,
              attempts: newAttempts,
              finishedAt: now
            })
            .where(eq(webhookDeliveries.id, d.id));
          failed += 1;
          incCounter('webhook_deliveries_failed', {}, 1);
        } else {
          await opts.db
            .update(webhookDeliveries)
            .set({
              lastError: `HTTP ${res.status}: ${errorText.slice(0, 500)}`,
              attempts: newAttempts,
              nextAttemptAt: new Date(Date.now() + backoffMs(newAttempts))
            })
            .where(eq(webhookDeliveries.id, d.id));
        }
      }
    } catch (err: any) {
      const maxAttempts = 5;

      if (newAttempts >= maxAttempts) {
        await opts.db
          .update(webhookDeliveries)
          .set({
            status: 'failed',
            lastError: err?.message ?? 'Unknown error',
            attempts: newAttempts,
            finishedAt: now
          })
          .where(eq(webhookDeliveries.id, d.id));
        failed += 1;
        incCounter('webhook_deliveries_failed', {}, 1);
      } else {
        await opts.db
          .update(webhookDeliveries)
          .set({
            lastError: err?.message ?? 'Unknown error',
            attempts: newAttempts,
            nextAttemptAt: new Date(Date.now() + backoffMs(newAttempts))
          })
          .where(eq(webhookDeliveries.id, d.id));
      }
    }
  }

  return { processed, delivered, failed };
}
