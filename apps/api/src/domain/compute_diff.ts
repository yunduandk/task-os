import { eq, inArray, and, isNull } from 'drizzle-orm';
import type { createDb } from '../db/client.js';
import type { ComputedDiff, Operation } from '../db/schema.js';
import {
  lists,
  listMembers,
  tasks,
  taskWatchers,
  taskComments,
  taskDependencies,
  users,
  workspaceMembers,
  taskInstanceOverrides,
  taskLinks,
  taskAttachments,
  timeBlocks,
  reminders,
  workspaceNotificationSettings,
  userNotificationSettings,
  deviceNotificationSettings,
  pushDevices,
  workspaceApprovalSettings,
  workflows,
  webhookSubscriptions
} from '../db/schema.js';
import { ApiError } from '../http/errors.js';

function defaultNotificationSettings(workspaceId: string) {
  return {
    workspaceId,
    remindersEnabled: true,
    approvalsEnabled: true,
    agentFailuresEnabled: true,
    syncFailuresEnabled: true,
    dndEnabled: false,
    dndStartMin: null,
    dndEndMin: null,
    tzid: null
  };
}

function defaultApprovalSettings(workspaceId: string) {
  return {
    workspaceId,
    approverRoles: ['manager', 'boss'],
    approverUserIds: [],
    allowSelfApprove: false,
    defaultTtlMinutes: null,
    defaultSlaMinutes: null,
    escalateAfterMinutes: null
  };
}

export async function computeDiff(opts: {
  db: ReturnType<typeof createDb>['db'];
  workspaceId: string;
  operations: Operation[];
}): Promise<ComputedDiff> {
  const diff: ComputedDiff = {
    summary: { affected: 0, byType: {} },
    items: []
  };

  // Operations in the same ChangeSet can reference resources created earlier in the operations list.
  // We model those "virtual" resources here so computeDiff doesn't reject valid pipelines.
  const createdTasksById = new Map<string, any>();
  const createdTimeBlocksById = new Map<string, any>();
  for (const op of opts.operations) {
    if (op.type !== 'task.create') continue;
    const id = (op.task as any)?.id;
    if (!id || typeof id !== 'string') continue;
    if (createdTasksById.has(id)) continue;

    const t = op.task as any;
    createdTasksById.set(id, {
      id,
      workspaceId: opts.workspaceId,
      listId: t.listId ?? null,
      title: t.title,
      description: t.description ?? '',
      status: t.status ?? 'todo',
      priority: t.priority ?? 0,
      tags: t.tags ?? [],
      sourceType: t.sourceType ?? 'human',
      sourceRef: t.sourceRef ?? null,
      rrule: t.rrule ?? null,
      rruleTzid: t.rruleTzid ?? null,
      startAt: t.startAt ?? null,
      dueAt: t.dueAt ?? null,
      estimatedMinutes: t.estimatedMinutes ?? null,
      parentTaskId: t.parentTaskId ?? null,
      assigneeUserId: null,
      version: 0,
      deletedAt: null
    });
  }

  for (const op of opts.operations) {
    if (op.type !== 'timeblock.create') continue;
    const id = (op.timeblock as any)?.id;
    if (!id || typeof id !== 'string') continue;
    if (createdTimeBlocksById.has(id)) continue;

    const tb = op.timeblock as any;
    createdTimeBlocksById.set(id, {
      id,
      workspaceId: opts.workspaceId,
      taskId: tb.taskId ?? null,
      title: tb.title ?? '',
      startAt: tb.startAt,
      endAt: tb.endAt,
      version: 0
    });
  }

  const taskIds: string[] = [];
  const listIds: string[] = [];
  const timeBlockIds: string[] = [];
  const commentIds: string[] = [];
  const workflowIds: string[] = [];
  const webhookSubscriptionIds: string[] = [];

  for (const op of opts.operations) {
    if (op.type === 'list.reorder' || op.type === 'list.access.set') listIds.push(op.listId);
    if (op.type === 'list.member.add' || op.type === 'list.member.update_role' || op.type === 'list.member.remove') listIds.push(op.listId);

    if (op.type === 'task.update' || op.type === 'task.soft_delete' || op.type === 'task.hard_delete' || op.type === 'task.restore') taskIds.push(op.taskId);
    if (op.type === 'task.link.add') taskIds.push(op.taskId);
    if (op.type === 'task.attachment.add') taskIds.push(op.taskId);
    if (op.type === 'task.instance.set_status' || op.type === 'task.instance.override') taskIds.push(op.taskId);
    if (op.type === 'task.recurrence.modify_future') taskIds.push(op.taskId);
    if (op.type === 'task.assign' || op.type === 'task.watcher.add' || op.type === 'task.watcher.remove' || op.type === 'task.comment.add') taskIds.push(op.taskId);
    if (op.type === 'task.comment.remove') commentIds.push(op.commentId);
    if (op.type === 'task.dependency.add' || op.type === 'task.dependency.remove') {
      taskIds.push(op.blockerTaskId, op.blockedTaskId);
    }

    if (op.type === 'timeblock.update' || op.type === 'timeblock.move' || op.type === 'timeblock.delete') timeBlockIds.push(op.timeblockId);

    if (op.type === 'workflow.update' || op.type === 'workflow.delete') workflowIds.push(op.workflowId);
    if (op.type === 'webhook.subscription.update' || op.type === 'webhook.subscription.delete') webhookSubscriptionIds.push(op.subscriptionId);
  }

  const uniqueTaskIds = Array.from(new Set(taskIds.filter(Boolean)));
  const uniqueListIds = Array.from(new Set(listIds.filter(Boolean)));
  const uniqueTimeBlockIds = Array.from(new Set(timeBlockIds.filter(Boolean)));
  const uniqueCommentIds = Array.from(new Set(commentIds.filter(Boolean)));
  const uniqueWorkflowIds = Array.from(new Set(workflowIds.filter(Boolean)));
  const uniqueWebhookSubscriptionIds = Array.from(new Set(webhookSubscriptionIds.filter(Boolean)));

  const existingTasks = uniqueTaskIds.length
    ? await opts.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.workspaceId, opts.workspaceId), inArray(tasks.id, uniqueTaskIds)))
    : [];

  const existingLists = uniqueListIds.length
    ? await opts.db
        .select()
        .from(lists)
        .where(and(eq(lists.workspaceId, opts.workspaceId), inArray(lists.id, uniqueListIds)))
    : [];

  const existingTimeBlocks = uniqueTimeBlockIds.length
    ? await opts.db
        .select()
        .from(timeBlocks)
        .where(and(eq(timeBlocks.workspaceId, opts.workspaceId), inArray(timeBlocks.id, uniqueTimeBlockIds)))
    : [];

  const existingComments = uniqueCommentIds.length
    ? await opts.db
        .select()
        .from(taskComments)
        .where(and(eq(taskComments.workspaceId, opts.workspaceId), inArray(taskComments.id, uniqueCommentIds)))
    : [];

  const approvalSettingsRows = await opts.db
    .select()
    .from(workspaceApprovalSettings)
    .where(eq(workspaceApprovalSettings.workspaceId, opts.workspaceId))
    .limit(1);

  const workflowRows = uniqueWorkflowIds.length
    ? await opts.db
        .select()
        .from(workflows)
        .where(and(eq(workflows.workspaceId, opts.workspaceId), inArray(workflows.id, uniqueWorkflowIds)))
    : [];

  const webhookRows = uniqueWebhookSubscriptionIds.length
    ? await opts.db
        .select()
        .from(webhookSubscriptions)
        .where(and(eq(webhookSubscriptions.workspaceId, opts.workspaceId), inArray(webhookSubscriptions.id, uniqueWebhookSubscriptionIds)))
    : [];

  const taskById = new Map(existingTasks.map((t) => [t.id, t] as const));
  const listById = new Map(existingLists.map((l) => [l.id, l] as const));
  const timeBlockById = new Map(existingTimeBlocks.map((t) => [t.id, t] as const));
  const commentById = new Map(existingComments.map((c) => [c.id, c] as const));
  const workflowById = new Map((workflowRows as any[]).map((w) => [w.id, w] as const));
  const webhookById = new Map((webhookRows as any[]).map((s) => [s.id, s] as const));
  const approvalSettings = (approvalSettingsRows as any[])[0] ?? null;

  for (const [id, t] of createdTasksById) {
    if (!taskById.has(id)) taskById.set(id, t);
  }

  for (const [id, t] of createdTimeBlocksById) {
    if (!timeBlockById.has(id)) timeBlockById.set(id, t);
  }

  for (const op of opts.operations) {
    if (op.type === 'list.create') {
      diff.items.push({
        resourceType: 'list',
        resourceId: 'new',
        opType: op.type,
        before: null,
        after: { name: op.list.name, sortOrder: op.list.sortOrder ?? 0 }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'list.reorder') {
      const before = listById.get(op.listId);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `List not found: ${op.listId}`
        });
      }

      diff.items.push({
        resourceType: 'list',
        resourceId: before.id,
        opType: op.type,
        before,
        after: { ...before, sortOrder: op.sortOrder }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'list.access.set') {
      const before = listById.get(op.listId);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `List not found: ${op.listId}`
        });
      }

      diff.items.push({
        resourceType: 'list',
        resourceId: before.id,
        opType: op.type,
        before,
        after: { ...before, access: op.access }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'list.member.add' || op.type === 'list.member.update_role' || op.type === 'list.member.remove') {
      const key = `${op.listId}:${op.userId}`;

      const existing = (
        await opts.db
          .select()
          .from(listMembers)
          .where(
            and(
              eq(listMembers.workspaceId, opts.workspaceId),
              eq(listMembers.listId, op.listId),
              eq(listMembers.userId, op.userId)
            )
          )
          .limit(1)
      )[0] ?? null;

      if (op.type === 'list.member.add') {
        diff.items.push({
          resourceType: 'list_member',
          resourceId: key,
          opType: op.type,
          before: existing,
          after: { workspaceId: opts.workspaceId, listId: op.listId, userId: op.userId, role: op.role }
        });
      } else if (op.type === 'list.member.update_role') {
        diff.items.push({
          resourceType: 'list_member',
          resourceId: key,
          opType: op.type,
          before: existing,
          after: existing ? { ...existing, role: op.role } : { workspaceId: opts.workspaceId, listId: op.listId, userId: op.userId, role: op.role }
        });
      } else {
        diff.items.push({
          resourceType: 'list_member',
          resourceId: key,
          opType: op.type,
          before: existing,
          after: null
        });
      }

      bump(diff, op.type);
      continue;
    }

    if (op.type === 'approval_settings.update') {
      const before = approvalSettings ?? defaultApprovalSettings(opts.workspaceId);
      const patch: any = op.patch ?? {};
      const after = {
        ...before,
        approverRoles: Array.isArray(patch.approverRoles) ? patch.approverRoles : (before as any).approverRoles,
        approverUserIds: Array.isArray(patch.approverUserIds) ? patch.approverUserIds : (before as any).approverUserIds,
        allowSelfApprove: typeof patch.allowSelfApprove === 'boolean' ? patch.allowSelfApprove : (before as any).allowSelfApprove,
        defaultTtlMinutes: 'defaultTtlMinutes' in patch ? (patch.defaultTtlMinutes ?? null) : (before as any).defaultTtlMinutes ?? null,
        defaultSlaMinutes: 'defaultSlaMinutes' in patch ? (patch.defaultSlaMinutes ?? null) : (before as any).defaultSlaMinutes ?? null,
        escalateAfterMinutes: 'escalateAfterMinutes' in patch ? (patch.escalateAfterMinutes ?? null) : (before as any).escalateAfterMinutes ?? null
      };

      diff.items.push({
        resourceType: 'approval_settings',
        resourceId: opts.workspaceId,
        opType: op.type,
        before: approvalSettings ? before : null,
        after
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'workflow.create') {
      diff.items.push({
        resourceType: 'workflow',
        resourceId: 'new',
        opType: op.type,
        before: null,
        after: {
          id: (op.workflow as any)?.id ?? null,
          name: op.workflow.name,
          enabled: op.workflow.enabled ?? true,
          trigger: op.workflow.trigger,
          actions: op.workflow.actions,
          maxRunsPerHour: op.workflow.maxRunsPerHour ?? 60
        }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'workflow.update') {
      const before = workflowById.get(op.workflowId);
      if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: `Workflow not found: ${op.workflowId}` });
      diff.items.push({
        resourceType: 'workflow',
        resourceId: before.id,
        opType: op.type,
        before,
        after: { ...before, ...op.patch }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'workflow.delete') {
      const before = workflowById.get(op.workflowId);
      if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: `Workflow not found: ${op.workflowId}` });
      diff.items.push({
        resourceType: 'workflow',
        resourceId: before.id,
        opType: op.type,
        before,
        after: null
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'webhook.subscription.create') {
      diff.items.push({
        resourceType: 'webhook_subscription',
        resourceId: 'new',
        opType: op.type,
        before: null,
        after: {
          id: (op.subscription as any)?.id ?? null,
          name: op.subscription.name,
          url: op.subscription.url,
          secret: '***',
          eventTypes: op.subscription.eventTypes ?? [],
          enabled: op.subscription.enabled ?? true
        }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'webhook.subscription.update') {
      const before0 = webhookById.get(op.subscriptionId);
      if (!before0) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: `Webhook subscription not found: ${op.subscriptionId}` });
      const after: any = { ...before0, ...op.patch };
      if ((op.patch as any)?.secret) after.secret = '***';
      diff.items.push({
        resourceType: 'webhook_subscription',
        resourceId: before0.id,
        opType: op.type,
        before: { ...before0, secret: '***' },
        after
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'webhook.subscription.delete') {
      const before = webhookById.get(op.subscriptionId);
      if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: `Webhook subscription not found: ${op.subscriptionId}` });
      diff.items.push({
        resourceType: 'webhook_subscription',
        resourceId: before.id,
        opType: op.type,
        before: { ...before, secret: '***' },
        after: null
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'task.create') {
      diff.items.push({
        resourceType: 'task',
        resourceId: 'new',
        opType: op.type,
        before: null,
        after: op.task
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'task.assign') {
      const before = taskById.get(op.taskId);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Task not found: ${op.taskId}`
        });
      }
      if (before.deletedAt) {
        throw new ApiError({
          code: 'CONFLICT',
          statusCode: 409,
          message: `Task is deleted: ${op.taskId}`
        });
      }

      diff.items.push({
        resourceType: 'task',
        resourceId: before.id,
        opType: op.type,
        before,
        after: { ...before, assigneeUserId: op.userId }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'task.watcher.add' || op.type === 'task.watcher.remove') {
      const beforeTask = taskById.get(op.taskId);
      if (!beforeTask) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Task not found: ${op.taskId}`
        });
      }
      if (beforeTask.deletedAt) {
        throw new ApiError({
          code: 'CONFLICT',
          statusCode: 409,
          message: `Task is deleted: ${op.taskId}`
        });
      }

      const existing = (
        await opts.db
          .select()
          .from(taskWatchers)
          .where(
            and(
              eq(taskWatchers.workspaceId, opts.workspaceId),
              eq(taskWatchers.taskId, op.taskId),
              eq(taskWatchers.userId, op.userId)
            )
          )
          .limit(1)
      )[0] ?? null;

      diff.items.push({
        resourceType: 'task_watcher',
        resourceId: `${op.taskId}:${op.userId}`,
        opType: op.type,
        before: existing,
        after: op.type === 'task.watcher.add' ? { workspaceId: opts.workspaceId, taskId: op.taskId, userId: op.userId } : null
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'task.comment.add') {
      const beforeTask = taskById.get(op.taskId);
      if (!beforeTask) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Task not found: ${op.taskId}`
        });
      }
      if (beforeTask.deletedAt) {
        throw new ApiError({
          code: 'CONFLICT',
          statusCode: 409,
          message: `Task is deleted: ${op.taskId}`
        });
      }

      diff.items.push({
        resourceType: 'task_comment',
        resourceId: 'new',
        opType: op.type,
        before: null,
        after: { taskId: op.taskId, body: op.body }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'task.comment.remove') {
      const before = commentById.get(op.commentId);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Comment not found: ${op.commentId}`
        });
      }
      diff.items.push({
        resourceType: 'task_comment',
        resourceId: before.id,
        opType: op.type,
        before,
        after: { ...before, deletedAt: 'deleted' }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'task.dependency.add' || op.type === 'task.dependency.remove') {
      const key = `${op.blockerTaskId}:${op.blockedTaskId}`;
      const existing = (
        await opts.db
          .select()
          .from(taskDependencies)
          .where(
            and(
              eq(taskDependencies.workspaceId, opts.workspaceId),
              eq(taskDependencies.blockerTaskId, op.blockerTaskId),
              eq(taskDependencies.blockedTaskId, op.blockedTaskId)
            )
          )
          .limit(1)
      )[0] ?? null;

      diff.items.push({
        resourceType: 'task_dependency',
        resourceId: key,
        opType: op.type,
        before: existing,
        after: op.type === 'task.dependency.add' ? { workspaceId: opts.workspaceId, blockerTaskId: op.blockerTaskId, blockedTaskId: op.blockedTaskId } : null
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'task.update') {
      const before = taskById.get(op.taskId);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Task not found: ${op.taskId}`
        });
      }
      if (before.deletedAt) {
        throw new ApiError({
          code: 'CONFLICT',
          statusCode: 409,
          message: `Task is deleted: ${op.taskId}`
        });
      }

      diff.items.push({
        resourceType: 'task',
        resourceId: before.id,
        opType: op.type,
        before,
        after: { ...before, ...op.patch }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'task.recurrence.modify_future') {
      const before = taskById.get(op.taskId);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Task not found: ${op.taskId}`
        });
      }
      if (before.deletedAt) {
        throw new ApiError({
          code: 'CONFLICT',
          statusCode: 409,
          message: `Task is deleted: ${op.taskId}`
        });
      }
      if (!before.rrule || !before.dueAt) {
        throw new ApiError({
          code: 'CONFLICT',
          statusCode: 409,
          message: `Task is not recurring (rrule + dueAt required): ${op.taskId}`
        });
      }

      const fromOcc = new Date(op.fromOccurrenceAt);
      if (Number.isNaN(fromOcc.getTime())) {
        throw new ApiError({
          code: 'VALIDATION_ERROR',
          statusCode: 400,
          message: `Invalid fromOccurrenceAt: ${op.fromOccurrenceAt}`
        });
      }

      const untilIso = new Date(fromOcc.getTime() - 1).toISOString();
      const oldRrule = setRRuleUntil(before.rrule, untilIso);

      diff.items.push({
        resourceType: 'task',
        resourceId: before.id,
        opType: op.type,
        before,
        after: { ...before, rrule: oldRrule }
      });
      bump(diff, op.type);

      const futureRrule = op.patch.rrule != null ? op.patch.rrule : stripRRuleUntilAndCount(before.rrule);
      const futureDueAt = op.patch.dueAt ?? op.fromOccurrenceAt;

      diff.items.push({
        resourceType: 'task',
        resourceId: 'new',
        opType: op.type,
        before: null,
        after: {
          ...before,
          ...op.patch,
          status: 'todo',
          rrule: futureRrule,
          dueAt: futureDueAt,
          sourceRef: `recurrence.split_from:${before.id}`
        }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'task.instance.set_status') {
      const beforeTask = taskById.get(op.taskId);
      if (!beforeTask) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Task not found: ${op.taskId}`
        });
      }

      const occ = new Date(op.occurrenceAt);
      const existing = (
        await opts.db
          .select()
          .from(taskInstanceOverrides)
          .where(and(eq(taskInstanceOverrides.workspaceId, opts.workspaceId), eq(taskInstanceOverrides.taskId, beforeTask.id), eq(taskInstanceOverrides.occurrenceAt, occ)))
          .limit(1)
      )[0];

      diff.items.push({
        resourceType: 'task_instance',
        resourceId: `${beforeTask.id}:${occ.toISOString()}`,
        opType: op.type,
        before: existing ?? { taskId: beforeTask.id, occurrenceAt: occ.toISOString(), status: 'todo' },
        after: { taskId: beforeTask.id, occurrenceAt: occ.toISOString(), status: op.status }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'task.instance.override') {
      const beforeTask = taskById.get(op.taskId);
      if (!beforeTask) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Task not found: ${op.taskId}`
        });
      }

      const occ = new Date(op.occurrenceAt);
      const existing = (
        await opts.db
          .select()
          .from(taskInstanceOverrides)
          .where(and(eq(taskInstanceOverrides.workspaceId, opts.workspaceId), eq(taskInstanceOverrides.taskId, beforeTask.id), eq(taskInstanceOverrides.occurrenceAt, occ)))
          .limit(1)
      )[0];

      diff.items.push({
        resourceType: 'task_instance',
        resourceId: `${beforeTask.id}:${occ.toISOString()}`,
        opType: op.type,
        before: existing ?? { taskId: beforeTask.id, occurrenceAt: occ.toISOString(), status: 'todo', titleOverride: null, descriptionOverride: null },
        after: {
          taskId: beforeTask.id,
          occurrenceAt: occ.toISOString(),
          status: existing?.status ?? 'todo',
          titleOverride: op.patch.title ?? existing?.titleOverride ?? null,
          descriptionOverride: op.patch.description ?? existing?.descriptionOverride ?? null
        }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'timeblock.create') {
      diff.items.push({
        resourceType: 'time_block',
        resourceId: 'new',
        opType: op.type,
        before: null,
        after: op.timeblock
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'timeblock.update') {
      const before = timeBlockById.get(op.timeblockId);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `TimeBlock not found: ${op.timeblockId}`
        });
      }

      diff.items.push({
        resourceType: 'time_block',
        resourceId: before.id,
        opType: op.type,
        before,
        after: { ...before, ...op.patch }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'timeblock.move') {
      const before = timeBlockById.get(op.timeblockId);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `TimeBlock not found: ${op.timeblockId}`
        });
      }

      diff.items.push({
        resourceType: 'time_block',
        resourceId: before.id,
        opType: op.type,
        before,
        after: { ...before, startAt: op.startAt, endAt: op.endAt }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'timeblock.delete') {
      const before = timeBlockById.get(op.timeblockId);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `TimeBlock not found: ${op.timeblockId}`
        });
      }

      diff.items.push({
        resourceType: 'time_block',
        resourceId: before.id,
        opType: op.type,
        before,
        after: null
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'reminder.create') {
      diff.items.push({
        resourceType: 'task',
        resourceId: op.taskId,
        opType: op.type,
        before: null,
        after: op
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'reminder.cancel') {
      const [before] = await opts.db
        .select()
        .from(reminders)
        .where(and(eq(reminders.workspaceId, opts.workspaceId), eq(reminders.id, op.reminderId)))
        .limit(1);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Reminder not found: ${op.reminderId}`
        });
      }

      diff.items.push({
        resourceType: 'reminder',
        resourceId: before.id,
        opType: op.type,
        before,
        after: { ...before, status: 'canceled' }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'reminder.retry') {
      const [before] = await opts.db
        .select()
        .from(reminders)
        .where(and(eq(reminders.workspaceId, opts.workspaceId), eq(reminders.id, op.reminderId)))
        .limit(1);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Reminder not found: ${op.reminderId}`
        });
      }

      diff.items.push({
        resourceType: 'reminder',
        resourceId: before.id,
        opType: op.type,
        before,
        after: {
          ...before,
          status: 'scheduled',
          attempts: 0,
          lastError: null,
          nextAttemptAt: new Date().toISOString()
        }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'notification_settings.update') {
      const [before] = await opts.db
        .select()
        .from(workspaceNotificationSettings)
        .where(eq(workspaceNotificationSettings.workspaceId, opts.workspaceId))
        .limit(1);

      const base = before ?? defaultNotificationSettings(opts.workspaceId);
      const p = op.patch ?? {};

      diff.items.push({
        resourceType: 'notification_settings',
        resourceId: opts.workspaceId,
        opType: op.type,
        before: before ?? null,
        after: {
          ...base,
          remindersEnabled: typeof p.remindersEnabled === 'boolean' ? p.remindersEnabled : base.remindersEnabled,
          approvalsEnabled: typeof p.approvalsEnabled === 'boolean' ? p.approvalsEnabled : base.approvalsEnabled,
          agentFailuresEnabled:
            typeof p.agentFailuresEnabled === 'boolean'
              ? p.agentFailuresEnabled
              : base.agentFailuresEnabled,
          syncFailuresEnabled:
            typeof p.syncFailuresEnabled === 'boolean' ? p.syncFailuresEnabled : base.syncFailuresEnabled,
          dndEnabled: typeof p.dndEnabled === 'boolean' ? p.dndEnabled : base.dndEnabled,
          dndStartMin: 'dndStartMin' in p ? (p.dndStartMin ?? null) : base.dndStartMin,
          dndEndMin: 'dndEndMin' in p ? (p.dndEndMin ?? null) : base.dndEndMin,
          tzid: 'tzid' in p ? (p.tzid ?? null) : base.tzid
        }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'user_notification_settings.update') {
      const p = op.patch ?? {};
      const defaultUserSettings = {
        defaultReminderOffsetMinutes: null as number | null,
        emailEnabled: true,
        pushEnabled: true,
        dndEnabled: false,
        dndStartMin: null as number | null,
        dndEndMin: null as number | null,
        tzid: null as string | null
      };

      diff.items.push({
        resourceType: 'user_notification_settings',
        resourceId: 'current_user',
        opType: op.type,
        before: null, // We don't have access to the current user ID in compute_diff context
        after: {
          ...defaultUserSettings,
          defaultReminderOffsetMinutes: 'defaultReminderOffsetMinutes' in p ? (p.defaultReminderOffsetMinutes ?? null) : defaultUserSettings.defaultReminderOffsetMinutes,
          emailEnabled: typeof p.emailEnabled === 'boolean' ? p.emailEnabled : defaultUserSettings.emailEnabled,
          pushEnabled: typeof p.pushEnabled === 'boolean' ? p.pushEnabled : defaultUserSettings.pushEnabled,
          dndEnabled: typeof p.dndEnabled === 'boolean' ? p.dndEnabled : defaultUserSettings.dndEnabled,
          dndStartMin: 'dndStartMin' in p ? (p.dndStartMin ?? null) : defaultUserSettings.dndStartMin,
          dndEndMin: 'dndEndMin' in p ? (p.dndEndMin ?? null) : defaultUserSettings.dndEndMin,
          tzid: 'tzid' in p ? (p.tzid ?? null) : defaultUserSettings.tzid
        }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'device_notification_settings.update') {
      const p = op.patch ?? {};
      const defaultDeviceSettings = {
        pushEnabled: true,
        dndOverride: false
      };

      diff.items.push({
        resourceType: 'device_notification_settings',
        resourceId: op.deviceId,
        opType: op.type,
        before: null,
        after: {
          deviceId: op.deviceId,
          ...defaultDeviceSettings,
          pushEnabled: typeof p.pushEnabled === 'boolean' ? p.pushEnabled : defaultDeviceSettings.pushEnabled,
          dndOverride: typeof p.dndOverride === 'boolean' ? p.dndOverride : defaultDeviceSettings.dndOverride
        }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'notification.ack') {
      diff.items.push({
        resourceType: 'task',
        resourceId: 'unknown',
        opType: op.type,
        before: { notificationId: op.notificationId, status: 'pending' },
        after: { notificationId: op.notificationId, status: 'acked' }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'task.soft_delete') {
      const before = taskById.get(op.taskId);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Task not found: ${op.taskId}`
        });
      }

      diff.items.push({
        resourceType: 'task',
        resourceId: before.id,
        opType: op.type,
        before,
        after: { ...before, deletedAt: new Date().toISOString() }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'task.hard_delete') {
      const before = taskById.get(op.taskId);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Task not found: ${op.taskId}`
        });
      }

      diff.items.push({
        resourceType: 'task',
        resourceId: before.id,
        opType: op.type,
        before,
        after: null
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'task.restore') {
      const before = taskById.get(op.taskId);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Task not found: ${op.taskId}`
        });
      }

      diff.items.push({
        resourceType: 'task',
        resourceId: before.id,
        opType: op.type,
        before,
        after: { ...before, deletedAt: null }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'task.link.add') {
      const before = taskById.get(op.taskId);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Task not found: ${op.taskId}`
        });
      }
      if (before.deletedAt) {
        throw new ApiError({
          code: 'CONFLICT',
          statusCode: 409,
          message: `Task is deleted: ${op.taskId}`
        });
      }

      diff.items.push({
        resourceType: 'task_link',
        resourceId: 'new',
        opType: op.type,
        before: null,
        after: { taskId: before.id, url: op.link.url, title: op.link.title ?? null }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'task.link.remove') {
      const [before] = await opts.db
        .select()
        .from(taskLinks)
        .where(and(eq(taskLinks.workspaceId, opts.workspaceId), eq(taskLinks.id, op.linkId)))
        .limit(1);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Link not found: ${op.linkId}`
        });
      }

      diff.items.push({
        resourceType: 'task_link',
        resourceId: before.id,
        opType: op.type,
        before,
        after: null
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'workspace.member.add') {
      const email = String(op.member.email ?? '').trim().toLowerCase();
      if (!email) throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'email is required' });

      const [u] = await opts.db.select().from(users).where(eq(users.email, email)).limit(1);
      const userId = u?.id ?? 'new';

      const before = u
        ? (
            await opts.db
              .select()
              .from(workspaceMembers)
              .where(and(eq(workspaceMembers.workspaceId, opts.workspaceId), eq(workspaceMembers.userId, u.id)))
              .limit(1)
          )[0] ?? null
        : null;

      diff.items.push({
        resourceType: 'workspace_member',
        resourceId: String(u?.id ?? 'new'),
        opType: op.type,
        before,
        after: {
          user: { id: userId, email, displayName: op.member.displayName ?? null },
          role: op.member.role
        }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'workspace.member.update_role') {
      const [before] = await opts.db
        .select()
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, opts.workspaceId), eq(workspaceMembers.userId, op.userId)))
        .limit(1);

      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Member not found: ${op.userId}`
        });
      }

      diff.items.push({
        resourceType: 'workspace_member',
        resourceId: before.userId,
        opType: op.type,
        before,
        after: { ...before, role: op.role }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'workspace.member.remove') {
      const [before] = await opts.db
        .select()
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, opts.workspaceId), eq(workspaceMembers.userId, op.userId)))
        .limit(1);

      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Member not found: ${op.userId}`
        });
      }

      diff.items.push({
        resourceType: 'workspace_member',
        resourceId: before.userId,
        opType: op.type,
        before,
        after: null
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'task.attachment.add') {
      const before = taskById.get(op.taskId);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Task not found: ${op.taskId}`
        });
      }
      if (before.deletedAt) {
        throw new ApiError({
          code: 'CONFLICT',
          statusCode: 409,
          message: `Task is deleted: ${op.taskId}`
        });
      }

      diff.items.push({
        resourceType: 'task_attachment',
        resourceId: 'new',
        opType: op.type,
        before: null,
        after: {
          taskId: before.id,
          url: op.attachment.url,
          title: op.attachment.title ?? null,
          contentType: op.attachment.contentType ?? null,
          bytes: typeof op.attachment.bytes === 'number' ? op.attachment.bytes : null
        }
      });
      bump(diff, op.type);
      continue;
    }

    if (op.type === 'task.attachment.remove') {
      const [before] = await opts.db
        .select()
        .from(taskAttachments)
        .where(and(eq(taskAttachments.workspaceId, opts.workspaceId), eq(taskAttachments.id, op.attachmentId)))
        .limit(1);
      if (!before) {
        throw new ApiError({
          code: 'NOT_FOUND',
          statusCode: 404,
          message: `Attachment not found: ${op.attachmentId}`
        });
      }

      diff.items.push({
        resourceType: 'task_attachment',
        resourceId: before.id,
        opType: op.type,
        before,
        after: null
      });
      bump(diff, op.type);
      continue;
    }

    // Focus session operations
    if (op.type === 'focus_session.start') {
      const o = op as any;
      diff.items.push({
        resourceType: 'time_block', // Using time_block as closest resource type
        resourceId: 'new',
        opType: o.type,
        before: null,
        after: {
          kind: o.session.kind ?? 'pomodoro',
          taskId: o.session.taskId ?? null,
          title: o.session.title ?? '',
          plannedSeconds: o.session.plannedSeconds ?? 1500,
          startedAt: o.session.startedAt ?? new Date().toISOString()
        }
      });
      bump(diff, o.type);
      continue;
    }

    if (op.type === 'focus_session.finish' || op.type === 'focus_session.cancel') {
      const o = op as any;
      diff.items.push({
        resourceType: 'time_block',
        resourceId: o.sessionId,
        opType: o.type,
        before: { sessionId: o.sessionId, status: 'running' },
        after: { sessionId: o.sessionId, status: o.type === 'focus_session.finish' ? 'finished' : 'canceled', endedAt: o.endedAt ?? new Date().toISOString() }
      });
      bump(diff, o.type);
      continue;
    }

    // Handle remaining operations using a generic approach to avoid TypeScript narrowing issues
    const opType = (op as Operation).type;

    // Habit operations
    if (opType === 'habit.create') {
      const o = op as any;
      diff.items.push({
        resourceType: 'time_block',
        resourceId: 'new',
        opType: o.type,
        before: null,
        after: {
          title: o.habit.title,
          notes: o.habit.notes ?? '',
          targetPerDay: o.habit.targetPerDay ?? 1,
          unit: o.habit.unit ?? '次'
        }
      });
      bump(diff, o.type);
      continue;
    }

    if (opType === 'habit.update' || opType === 'habit.archive' || opType === 'habit.restore') {
      const o = op as any;
      diff.items.push({
        resourceType: 'time_block',
        resourceId: o.habitId,
        opType: o.type,
        before: { habitId: o.habitId },
        after: { habitId: o.habitId, patch: o.patch ?? {} }
      });
      bump(diff, o.type);
      continue;
    }

    if (opType === 'habit.entry.set') {
      const o = op as any;
      diff.items.push({
        resourceType: 'time_block',
        resourceId: `${o.habitId}:${o.day}`,
        opType: o.type,
        before: { habitId: o.habitId, day: o.day },
        after: { habitId: o.habitId, day: o.day, count: o.count, status: o.status ?? 'active' }
      });
      bump(diff, o.type);
      continue;
    }

    // Anniversary operations
    if (opType === 'anniversary.create') {
      const o = op as any;
      diff.items.push({
        resourceType: 'time_block',
        resourceId: 'new',
        opType: o.type,
        before: null,
        after: {
          title: o.anniversary.title,
          date: o.anniversary.date,
          isYearly: o.anniversary.isYearly ?? true
        }
      });
      bump(diff, o.type);
      continue;
    }

    if (opType === 'anniversary.update' || opType === 'anniversary.soft_delete' || opType === 'anniversary.restore') {
      const o = op as any;
      diff.items.push({
        resourceType: 'time_block',
        resourceId: o.anniversaryId,
        opType: o.type,
        before: { anniversaryId: o.anniversaryId },
        after: { anniversaryId: o.anniversaryId, patch: o.patch ?? {} }
      });
      bump(diff, o.type);
      continue;
    }

    // Workflow operations
    if (opType === 'workflow.create') {
      const o = op as any;
      diff.items.push({
        resourceType: 'workflow',
        resourceId: 'new',
        opType: o.type,
        before: null,
        after: {
          name: o.workflow.name,
          enabled: o.workflow.enabled ?? true,
          trigger: o.workflow.trigger,
          actions: o.workflow.actions
        }
      });
      bump(diff, o.type);
      continue;
    }

    if (opType === 'workflow.update') {
      const o = op as any;
      diff.items.push({
        resourceType: 'workflow',
        resourceId: o.workflowId,
        opType: o.type,
        before: { workflowId: o.workflowId },
        after: { workflowId: o.workflowId, patch: o.patch }
      });
      bump(diff, o.type);
      continue;
    }

    if (opType === 'workflow.delete') {
      const o = op as any;
      diff.items.push({
        resourceType: 'workflow',
        resourceId: o.workflowId,
        opType: o.type,
        before: { workflowId: o.workflowId },
        after: null
      });
      bump(diff, o.type);
      continue;
    }

    // Webhook operations
    if (opType === 'webhook.subscription.create') {
      const o = op as any;
      diff.items.push({
        resourceType: 'webhook_subscription',
        resourceId: 'new',
        opType: o.type,
        before: null,
        after: {
          name: o.subscription.name,
          url: o.subscription.url,
          eventTypes: o.subscription.eventTypes
        }
      });
      bump(diff, o.type);
      continue;
    }

    if (opType === 'webhook.subscription.update') {
      const o = op as any;
      diff.items.push({
        resourceType: 'webhook_subscription',
        resourceId: o.subscriptionId,
        opType: o.type,
        before: { subscriptionId: o.subscriptionId },
        after: { subscriptionId: o.subscriptionId, patch: o.patch }
      });
      bump(diff, o.type);
      continue;
    }

    if (opType === 'webhook.subscription.delete') {
      const o = op as any;
      diff.items.push({
        resourceType: 'webhook_subscription',
        resourceId: o.subscriptionId,
        opType: o.type,
        before: { subscriptionId: o.subscriptionId },
        after: null
      });
      bump(diff, o.type);
      continue;
    }

    // Approval settings
    if (opType === 'approval_settings.update') {
      const o = op as any;
      diff.items.push({
        resourceType: 'approval_settings',
        resourceId: opts.workspaceId,
        opType: o.type,
        before: null,
        after: { patch: o.patch }
      });
      bump(diff, o.type);
      continue;
    }

    // Workspace member operations
    if (opType === 'workspace.member.add') {
      const o = op as any;
      diff.items.push({
        resourceType: 'workspace_member',
        resourceId: 'new',
        opType: o.type,
        before: null,
        after: o.member
      });
      bump(diff, o.type);
      continue;
    }

    if (opType === 'workspace.member.update_role') {
      const o = op as any;
      diff.items.push({
        resourceType: 'workspace_member',
        resourceId: o.userId,
        opType: o.type,
        before: { userId: o.userId },
        after: { userId: o.userId, role: o.role }
      });
      bump(diff, o.type);
      continue;
    }

    if (opType === 'workspace.member.remove') {
      const o = op as any;
      diff.items.push({
        resourceType: 'workspace_member',
        resourceId: o.userId,
        opType: o.type,
        before: { userId: o.userId },
        after: null
      });
      bump(diff, o.type);
      continue;
    }

    // List access and member operations
    if (opType === 'list.access.set') {
      const o = op as any;
      diff.items.push({
        resourceType: 'list',
        resourceId: o.listId,
        opType: o.type,
        before: { listId: o.listId },
        after: { listId: o.listId, access: o.access }
      });
      bump(diff, o.type);
      continue;
    }

    if (opType === 'list.member.add' || opType === 'list.member.update_role' || opType === 'list.member.remove') {
      const o = op as any;
      diff.items.push({
        resourceType: 'list_member',
        resourceId: `${o.listId}:${o.userId}`,
        opType: o.type,
        before: { listId: o.listId, userId: o.userId },
        after: o.type === 'list.member.remove' ? null : { listId: o.listId, userId: o.userId, role: o.role }
      });
      bump(diff, o.type);
      continue;
    }

    // Planning preferences
    if (opType === 'planning_preference.create') {
      const o = op as any;
      diff.items.push({
        resourceType: 'planning_preference',
        resourceId: 'new',
        opType: o.type,
        before: null,
        after: o.preference
      });
      bump(diff, o.type);
      continue;
    }

    if (opType === 'planning_preference.update') {
      const o = op as any;
      diff.items.push({
        resourceType: 'planning_preference',
        resourceId: o.preferenceId,
        opType: o.type,
        before: { preferenceId: o.preferenceId },
        after: { preferenceId: o.preferenceId, patch: o.patch }
      });
      bump(diff, o.type);
      continue;
    }

    if (opType === 'planning_preference.delete') {
      const o = op as any;
      diff.items.push({
        resourceType: 'planning_preference',
        resourceId: o.preferenceId,
        opType: o.type,
        before: { preferenceId: o.preferenceId },
        after: null
      });
      bump(diff, o.type);
      continue;
    }

    // Unavailable times
    if (opType === 'unavailable_time.create') {
      const o = op as any;
      diff.items.push({
        resourceType: 'unavailable_time',
        resourceId: 'new',
        opType: o.type,
        before: null,
        after: o.unavailable
      });
      bump(diff, o.type);
      continue;
    }

    if (opType === 'unavailable_time.update') {
      const o = op as any;
      diff.items.push({
        resourceType: 'unavailable_time',
        resourceId: o.unavailableId,
        opType: o.type,
        before: { unavailableId: o.unavailableId },
        after: { unavailableId: o.unavailableId, patch: o.patch }
      });
      bump(diff, o.type);
      continue;
    }

    if (opType === 'unavailable_time.delete') {
      const o = op as any;
      diff.items.push({
        resourceType: 'unavailable_time',
        resourceId: o.unavailableId,
        opType: o.type,
        before: { unavailableId: o.unavailableId },
        after: null
      });
      bump(diff, o.type);
      continue;
    }

    // Fallback for any remaining operations - just record the operation type
    // This allows extensibility without breaking the exhaustive check
    const _op = op as Operation;
    diff.items.push({
      resourceType: 'workflow', // Generic fallback
      resourceId: 'unknown',
      opType: _op.type,
      before: null,
      after: { type: _op.type }
    });
    bump(diff, _op.type);
  }

  return diff;
}

function bump(diff: ComputedDiff, opType: string) {
  diff.summary.byType[opType] = (diff.summary.byType[opType] ?? 0) + 1;
  diff.summary.affected += 1;
}

function stripRRuleUntilAndCount(rrule: string) {
  return rrule
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((seg) => {
      const u = seg.toUpperCase();
      return !u.startsWith('UNTIL=') && !u.startsWith('COUNT=');
    })
    .join(';');
}

function setRRuleUntil(rrule: string, untilIsoUtc: string) {
  const base = stripRRuleUntilAndCount(rrule);
  return `${base};UNTIL=${untilIsoUtc}`;
}
