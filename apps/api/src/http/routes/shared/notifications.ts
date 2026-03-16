import { and, eq } from 'drizzle-orm';

import { notifications, outboxEvents } from '../../../db/schema.js';
import {
  requiresNotificationRecipient,
  shouldCreateNotificationType
} from '../../../domain/notification_type_policy.js';
import type { Actor } from '../../auth.js';

export async function upsertNotificationByDedupeKey(opts: {
  tx: any;
  workspaceId: string;
  userId?: string;
  type: string;
  resourceType: string;
  resourceId: string;
  dedupeKey: string;
  payload: any;
  deliveredAt?: Date | null;
}): Promise<any | null> {
  if (!shouldCreateNotificationType(opts.type)) {
    return null;
  }
  if (requiresNotificationRecipient(opts.type) && (!opts.userId || !opts.userId.trim())) {
    throw new Error(`notification recipient required for type=${opts.type}`);
  }

  const now = new Date();
  const payload = {
    ...(opts.payload ?? {}),
    ...(opts.userId && opts.userId.trim() ? { recipient_user_id: opts.userId.trim() } : {})
  };
  const [ins] = await opts.tx
    .insert(notifications)
    .values({
      workspaceId: opts.workspaceId,
      type: opts.type,
      resourceType: opts.resourceType,
      resourceId: opts.resourceId,
      payload,
      status: 'pending',
      dedupeKey: opts.dedupeKey,
      deliveredAt: opts.deliveredAt ?? now
    })
    .onConflictDoNothing()
    .returning();

  const row =
    ins ??
    (
      await opts.tx
        .select()
        .from(notifications)
        .where(and(eq(notifications.workspaceId, opts.workspaceId), eq(notifications.dedupeKey, opts.dedupeKey)))
        .limit(1)
    )[0];

  return row ?? null;
}

export async function emitNotificationCreatedOutbox(opts: {
  tx: any;
  workspaceId: string;
  notification: any;
  actor: Actor;
}) {
  await opts.tx.insert(outboxEvents).values({
    workspaceId: opts.workspaceId,
    eventType: 'notification.created',
    aggregateType: 'notification',
    aggregateId: opts.notification.id,
    payload: { notification: opts.notification, actor: opts.actor }
  });
}
