import { and, eq, inArray, lte } from 'drizzle-orm';

import type { Actor } from '../http/auth.js';
import type { Db, Reminder, Notification, WorkspaceNotificationSettings } from '../types/index.js';
import { outboxEvents, reminders, notifications, tasks, workspaceNotificationSettings } from '../db/schema.js';
import { defaultWorkspaceNotificationSettings, computeNextAllowedAtIfSuppressed } from './notification_settings.js';

export async function tickRemindersForWorkspace(opts: {
  db: Db;
  actor: Actor;
  limit: number;
  now?: Date;
}): Promise<{
  processed: number;
  createdNotificationIds: string[];
  suppressed: number;
}> {
  const now = opts.now ?? new Date();

  const [settingsRow] = await opts.db
    .select()
    .from(workspaceNotificationSettings)
    .where(eq(workspaceNotificationSettings.workspaceId, opts.actor.workspaceId))
    .limit(1);
  const settings = settingsRow ?? defaultWorkspaceNotificationSettings(opts.actor.workspaceId);

  const due = await opts.db
    .select()
    .from(reminders)
    .where(
      and(
        eq(reminders.workspaceId, opts.actor.workspaceId),
        eq(reminders.status, 'scheduled'),
        lte(reminders.nextAttemptAt, now)
      )
    )
    .orderBy(reminders.nextAttemptAt)
    .limit(opts.limit);
  const taskIds = Array.from(new Set((due ?? []).map((r: any) => r.taskId)));
  const taskRows = taskIds.length
    ? await opts.db
        .select({
          id: tasks.id,
          notifyUserId: tasks.notifyUserId,
          assigneeUserId: tasks.assigneeUserId,
          createdBy: tasks.createdBy
        })
        .from(tasks)
        .where(and(eq(tasks.workspaceId, opts.actor.workspaceId), inArray(tasks.id, taskIds)))
    : [];
  const taskById = new Map<string, { notifyUserId: string | null; assigneeUserId: string | null; createdBy: string | null }>();
  for (const row of taskRows as any[]) {
    taskById.set(row.id, {
      notifyUserId: row.notifyUserId ?? null,
      assigneeUserId: row.assigneeUserId ?? null,
      createdBy: row.createdBy ?? null
    });
  }

  let processed = 0;
  let suppressed = 0;
  const createdNotificationIds: string[] = [];

  for (const r of due) {
    try {
      const suppressedUntil = computeNextAllowedAtIfSuppressed(now, settings as WorkspaceNotificationSettings);
      if (suppressedUntil) {
        await opts.db
          .update(reminders)
          .set({ nextAttemptAt: suppressedUntil, updatedAt: now })
          .where(and(eq(reminders.workspaceId, opts.actor.workspaceId), eq(reminders.id, r.id)));
        processed += 1;
        suppressed += 1;
        continue;
      }

      const out = await opts.db.transaction(async (tx) => {
        const taskRecipient = taskById.get(r.taskId);
        const recipientUserId =
          taskRecipient?.notifyUserId ??
          taskRecipient?.assigneeUserId ??
          taskRecipient?.createdBy ??
          (opts.actor.actorType === 'human' ? opts.actor.actorId : null);
        if (!recipientUserId) {
          await tx
            .update(reminders)
            .set({ status: 'dead', lastError: 'missing notification recipient', updatedAt: now })
            .where(eq(reminders.id, r.id));
          return { wasNew: false, notifId: null };
        }
        const payload = {
          kind: r.kind,
          task_id: r.taskId,
          reminder_id: r.id,
          remind_at: new Date(r.remindAt).toISOString(),
          recipient_user_id: recipientUserId
        };

        const [ins] = await tx
          .insert(notifications)
          .values({
            workspaceId: opts.actor.workspaceId,
            type: 'reminder',
            resourceType: 'task',
            resourceId: r.taskId,
            payload,
            status: 'pending',
            dedupeKey: r.dedupeKey,
            deliveredAt: now
          })
          .onConflictDoNothing()
          .returning();

        const notif =
          ins ??
          (
            await tx
              .select()
              .from(notifications)
              .where(and(eq(notifications.workspaceId, opts.actor.workspaceId), eq(notifications.dedupeKey, r.dedupeKey)))
              .limit(1)
          )[0];

        if (!notif) throw new Error('Failed to upsert notification');

        await tx
          .update(reminders)
          .set({ status: 'sent', updatedAt: now })
          .where(eq(reminders.id, r.id));

        await tx.insert(outboxEvents).values({
          workspaceId: opts.actor.workspaceId,
          eventType: 'notification.created',
          aggregateType: 'notification',
          aggregateId: notif.id,
          payload: { notification: notif, actor: opts.actor }
        });

        return { wasNew: Boolean(ins), notifId: notif.id as string | null };
      });

      processed += 1;
      if (out.wasNew && out.notifId) createdNotificationIds.push(out.notifId);
    } catch (e: any) {
      const attempts = Number(r.attempts ?? 0) + 1;
      const backoffMs = Math.min(60 * 60 * 1000, Math.pow(2, Math.min(10, attempts)) * 1000);
      const nextAttemptAt = new Date(Date.now() + backoffMs);
      const dead = attempts >= 5;

      await opts.db
        .update(reminders)
        .set({
          attempts,
          lastError: String(e?.message ?? e),
          nextAttemptAt: dead ? now : nextAttemptAt,
          status: dead ? 'dead' : 'scheduled',
          updatedAt: now
        })
        .where(and(eq(reminders.workspaceId, opts.actor.workspaceId), eq(reminders.id, r.id)));

      if (dead) {
        await opts.db.insert(outboxEvents).values({
          workspaceId: opts.actor.workspaceId,
          eventType: 'reminder.dead_letter',
          aggregateType: 'reminder',
          aggregateId: r.id,
          payload: { reminder_id: r.id, task_id: r.taskId, last_error: String(e?.message ?? e) }
        });
      }
    }
  }

  return { processed, createdNotificationIds, suppressed };
}
