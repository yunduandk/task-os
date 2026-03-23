import { and, eq, inArray } from 'drizzle-orm';

import type { Actor } from '../http/auth.js';
import { notifications, pushDevices, pushDeliveries, tasks } from '../db/schema.js';
import type { PushProvider, PushDevice as PushDeviceShape, PushMessage } from '../push/provider.js';
import { incCounter } from '../obs/metrics.js';
import { getNotificationRecipientUserId } from './notification_type_policy.js';

function clamp(n: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, n));
}

function backoffMs(attempts: number) {
  const n = Math.max(0, Math.min(10, attempts));
  return Math.min(60 * 60_000, Math.pow(2, n) * 1000);
}

function toDeviceShape(row: any): PushDeviceShape {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId ?? null,
    provider: row.provider,
    platform: row.platform,
    token: row.token,
    label: row.label ?? null
  };
}

export async function dispatchPushForNotifications(opts: {
  db: any;
  actor: Actor;
  provider: PushProvider;
  notificationIds: string[];
  maxDevices?: number;
}): Promise<{
  attempted: number;
  sent: number;
  failed: number;
}> {
  const maxDevices = clamp(Number(opts.maxDevices ?? 20), 1, 200);
  if (!opts.notificationIds.length) return { attempted: 0, sent: 0, failed: 0 };

  const notifRows = await opts.db
    .select()
    .from(notifications)
    .where(and(eq(notifications.workspaceId, opts.actor.workspaceId), inArray(notifications.id, opts.notificationIds)));
  const notifs = (notifRows ?? []) as any[];
  if (!notifs.length) return { attempted: 0, sent: 0, failed: 0 };
  const recipientByNotificationId = new Map<string, string>();
  for (const notification of notifs) {
    const recipientUserId = getNotificationRecipientUserId(notification);
    if (recipientUserId) {
      recipientByNotificationId.set(String(notification.id), recipientUserId);
    }
  }
  if (!recipientByNotificationId.size) return { attempted: 0, sent: 0, failed: 0 };

  // Fetch task titles for reminder notifications (resourceType=task).
  const taskIds = Array.from(new Set(notifs.filter((n) => n.resourceType === 'task').map((n) => n.resourceId)));
  const taskRows = taskIds.length
    ? await opts.db
        .select({ id: tasks.id, title: tasks.title })
        .from(tasks)
        .where(and(eq(tasks.workspaceId, opts.actor.workspaceId), inArray(tasks.id, taskIds)))
    : [];
  const titleByTaskId = new Map<string, string>();
  for (const t of taskRows as any[]) titleByTaskId.set(t.id, t.title);

  const recipientUserIds = Array.from(new Set(recipientByNotificationId.values()));
  const deviceRows = await opts.db
    .select()
    .from(pushDevices)
    .where(
      and(
        eq(pushDevices.workspaceId, opts.actor.workspaceId),
        eq(pushDevices.enabled, true),
        inArray(pushDevices.userId, recipientUserIds)
      )
    )
    .limit(maxDevices);
  const devices = (deviceRows ?? [])
    .map(toDeviceShape)
    .filter((d: PushDeviceShape) => d.provider === opts.provider.name);
  if (!devices.length) return { attempted: 0, sent: 0, failed: 0 };
  const devicesByUserId = new Map<string, PushDeviceShape[]>();
  for (const device of devices) {
    if (!device.userId) continue;
    const rows = devicesByUserId.get(device.userId) ?? [];
    rows.push(device);
    devicesByUserId.set(device.userId, rows);
  }

  // Batch fetch existing deliveries to avoid N+1 queries
  const deliveryRows = await opts.db
    .select({ id: pushDeliveries.id, status: pushDeliveries.status, attempts: pushDeliveries.attempts, notificationId: pushDeliveries.notificationId, deviceId: pushDeliveries.deviceId })
    .from(pushDeliveries)
    .where(
      and(
        eq(pushDeliveries.workspaceId, opts.actor.workspaceId),
        inArray(pushDeliveries.notificationId, notifs.map((n: any) => n.id)),
        inArray(pushDeliveries.deviceId, devices.map((d: any) => d.id))
      )
    );
  const deliveryByKey = new Map<string, { id: string; status: string; attempts: number }>();
  for (const d of deliveryRows as any[]) {
    deliveryByKey.set(`${d.notificationId}:${d.deviceId}`, { id: d.id, status: d.status, attempts: d.attempts });
  }

  let attempted = 0;
  let sent = 0;
  let failed = 0;

  for (const n of notifs) {
    const taskTitle = n.resourceType === 'task' ? titleByTaskId.get(n.resourceId) : undefined;
    const msg: PushMessage = {
      title:
        n.type === 'reminder'
          ? '提醒'
          : n.type === 'task.assigned'
            ? '任务已指派给你'
            : n.type === 'task.notify'
              ? '你被设为通知人'
              : n.type === 'task.watcher.added'
                ? '你被加入关注'
            : String(n.type || '通知'),
      body: taskTitle ? taskTitle : '你有一条新通知',
      data: {
        notification_id: String(n.id),
        type: String(n.type || ''),
        resource_type: String(n.resourceType || ''),
        resource_id: String(n.resourceId || '')
      }
    };

    const recipientUserId = recipientByNotificationId.get(String(n.id));
    if (!recipientUserId) continue;
    const recipientDevices = devicesByUserId.get(recipientUserId) ?? [];
    if (!recipientDevices.length) continue;

    for (const d of recipientDevices) {
      attempted += 1;

      // Look up delivery from pre-fetched map (no N+1)
      const existing = deliveryByKey.get(`${n.id}:${d.id}`);
      if (existing && (existing.status === 'sent')) continue;

      const nextAttempts = existing ? Number(existing.attempts ?? 0) + 1 : 1;
      const now = new Date();

      const res = await opts.provider.send(d, msg);
      if (res.ok) {
        sent += 1;
        incCounter('task_os_push_deliveries_total', { provider: opts.provider.name, status: 'sent' }, 1);
        await opts.db
          .insert(pushDeliveries)
          .values({
            workspaceId: opts.actor.workspaceId,
            notificationId: n.id,
            deviceId: d.id,
            provider: opts.provider.name,
            status: 'sent',
            attempts: nextAttempts,
            lastError: null,
            nextAttemptAt: now,
            deliveredAt: now,
            updatedAt: now
          })
          .onConflictDoUpdate({
            target: [pushDeliveries.workspaceId, pushDeliveries.notificationId, pushDeliveries.deviceId],
            set: { status: 'sent', attempts: nextAttempts, lastError: null, nextAttemptAt: now, deliveredAt: now, updatedAt: now }
          });
      } else {
        failed += 1;
        incCounter('task_os_push_deliveries_total', { provider: opts.provider.name, status: 'failed' }, 1);
        const next = new Date(Date.now() + backoffMs(nextAttempts));
        await opts.db
          .insert(pushDeliveries)
          .values({
            workspaceId: opts.actor.workspaceId,
            notificationId: n.id,
            deviceId: d.id,
            provider: opts.provider.name,
            status: 'failed',
            attempts: nextAttempts,
            lastError: res.error,
            nextAttemptAt: next,
            deliveredAt: null,
            updatedAt: now
          })
          .onConflictDoUpdate({
            target: [pushDeliveries.workspaceId, pushDeliveries.notificationId, pushDeliveries.deviceId],
            set: { status: 'failed', attempts: nextAttempts, lastError: res.error, nextAttemptAt: next, updatedAt: now }
          });
      }
    }
  }

  return { attempted, sent, failed };
}
