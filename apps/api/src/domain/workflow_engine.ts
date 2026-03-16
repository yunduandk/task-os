import { and, desc, eq, gte, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import { workflows, workflowRuns, outboxEvents, tasks, changesets, notifications, lists, users } from '../db/schema.js';
import { decidePolicy } from './policy.js';
import { computeDiff } from './compute_diff.js';
import { incCounter } from '../obs/metrics.js';
import { shouldCreateNotificationType } from './notification_type_policy.js';

// Workflow trigger types
export type WorkflowTrigger =
  | { type: 'task.created'; filters?: { listId?: string; tags?: string[] } }
  | { type: 'task.updated'; filters?: { field?: string; fromValue?: any; toValue?: any } }
  | { type: 'task.completed'; filters?: { listId?: string } }
  | { type: 'task.due_soon'; minutesBefore?: number }
  | { type: 'task.overdue'; filters?: { listId?: string } }
  | { type: 'changeset.applied'; filters?: { actorType?: string } }
  | { type: 'approval.created'; filters?: {} }
  | { type: 'approval.decided'; filters?: { decision?: 'approved' | 'rejected' } }
  | { type: 'agent_run.succeeded'; filters?: {} }
  | { type: 'agent_run.failed'; filters?: {} }
  | { type: 'schedule'; cron?: string }; // Future: cron-based scheduling

// Workflow action types
export type WorkflowAction =
  | { type: 'task.update'; taskId?: string; patch: Record<string, any> }
  | { type: 'task.create'; task: { title: string; description?: string; listId?: string; priority?: string; tags?: string[] } }
  | { type: 'notification.create'; userId?: string; notificationType: string; message: string }
  | { type: 'webhook.call'; url: string; method?: 'GET' | 'POST'; payload?: any };

function clamp(n: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, n));
}

export async function evaluateWorkflowTriggers(opts: {
  db: any;
  workspaceId: string;
  outboxEvent: any;
}): Promise<{ triggered: number; runsCreated: number }> {
  const { db, workspaceId, outboxEvent } = opts;
  const eventType = outboxEvent.eventType;
  const payload = outboxEvent.payload ?? {};

  // Find enabled workflows that might match this event
  const allWorkflows = await db
    .select()
    .from(workflows)
    .where(and(eq(workflows.workspaceId, workspaceId), eq(workflows.enabled, true)));

  let triggered = 0;
  let runsCreated = 0;

  for (const workflow of allWorkflows) {
    const trigger = workflow.trigger as WorkflowTrigger;
    if (!trigger || !matchTrigger(trigger, eventType, payload)) continue;

    triggered += 1;

    // Rate limiting: check runs in the last hour
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const recentRuns = await db
      .select({ count: sql<number>`count(*)` })
      .from(workflowRuns)
      .where(
        and(
          eq(workflowRuns.workspaceId, workspaceId),
          eq(workflowRuns.workflowId, workflow.id),
          gte(workflowRuns.startedAt, oneHourAgo)
        )
      );

    const runCount = Number(recentRuns[0]?.count ?? 0);
    const maxRuns = workflow.maxRunsPerHour ?? 60;

    if (runCount >= maxRuns) {
      console.log(`Workflow ${workflow.id} rate limited: ${runCount}/${maxRuns} runs/hour`);
      continue;
    }

    // Check if we already ran for this event (idempotency)
    if (outboxEvent.id) {
      const [existingRun] = await db
        .select()
        .from(workflowRuns)
        .where(
          and(
            eq(workflowRuns.workspaceId, workspaceId),
            eq(workflowRuns.workflowId, workflow.id),
            eq(workflowRuns.triggerOutboxEventId, outboxEvent.id)
          )
        )
        .limit(1);

      if (existingRun) continue;
    }

    // Create workflow run
    const [run] = await db
      .insert(workflowRuns)
      .values({
        workspaceId,
        workflowId: workflow.id,
        triggerOutboxEventId: outboxEvent.id,
        triggerEventType: eventType,
        status: 'running'
      })
      .returning();

    runsCreated += 1;
    incCounter('workflow_runs_started', {}, 1);

    // Execute actions asynchronously (don't await)
    executeWorkflowActions({
      db,
      workspaceId,
      workflow,
      run,
      triggerPayload: payload
    }).catch((err) => {
      console.error(`Workflow run ${run.id} failed:`, err);
    });
  }

  return { triggered, runsCreated };
}

function matchTrigger(trigger: WorkflowTrigger, eventType: string, payload: any): boolean {
  switch (trigger.type) {
    case 'task.created':
      return eventType === 'task.created';
    case 'task.updated':
      return eventType === 'task.updated';
    case 'task.completed':
      return eventType === 'task.updated' && payload?.after?.status === 'completed';
    case 'task.due_soon':
    case 'task.overdue':
      // These would be evaluated by a scheduled job, not events
      return false;
    case 'changeset.applied':
      return eventType === 'changeset.applied';
    case 'approval.created':
      return eventType === 'approval.created';
    case 'approval.decided':
      return eventType === 'approval.approved' || eventType === 'approval.rejected';
    case 'agent_run.succeeded':
      return eventType === 'agent_run.succeeded';
    case 'agent_run.failed':
      return eventType === 'agent_run.failed';
    case 'schedule':
      // Schedule triggers are handled by a separate tick function
      return false;
    default:
      return false;
  }
}

async function executeWorkflowActions(opts: {
  db: any;
  workspaceId: string;
  workflow: any;
  run: any;
  triggerPayload: any;
}): Promise<void> {
  const { db, workspaceId, workflow, run, triggerPayload } = opts;
  const actions = workflow.actions as WorkflowAction[];
  const errors: string[] = [];
  const createdChangesetId: string | null = null;
  const createdNotificationIds: string[] = [];

  try {
    for (const action of actions) {
      try {
        const result = await executeAction({
          db,
          workspaceId,
          action,
          triggerPayload,
          run
        });

        if (result.changesetId) {
          // Would need to track this
        }
        if (result.notificationId) {
          createdNotificationIds.push(result.notificationId);
        }
      } catch (err: any) {
        errors.push(`Action ${action.type} failed: ${err.message}`);
      }
    }

    // Mark run as succeeded
    await db
      .update(workflowRuns)
      .set({
        status: errors.length ? 'failed' : 'succeeded',
        error: errors.length ? errors.join('; ') : null,
        createdNotificationIds,
        finishedAt: new Date()
      })
      .where(eq(workflowRuns.id, run.id));

    incCounter(errors.length ? 'workflow_runs_failed' : 'workflow_runs_succeeded', {}, 1);

    // Emit workflow run completed event
    await db.insert(outboxEvents).values({
      workspaceId,
      eventType: errors.length ? 'workflow_run.failed' : 'workflow_run.succeeded',
      aggregateType: 'workflow_run',
      aggregateId: run.id,
      payload: { workflow_run_id: run.id, workflow_id: workflow.id, errors }
    });
  } catch (err: any) {
    // Mark run as failed
    await db
      .update(workflowRuns)
      .set({
        status: 'failed',
        error: err.message,
        finishedAt: new Date()
      })
      .where(eq(workflowRuns.id, run.id));

    incCounter('workflow_runs_failed', {}, 1);

    await db.insert(outboxEvents).values({
      workspaceId,
      eventType: 'workflow_run.failed',
      aggregateType: 'workflow_run',
      aggregateId: run.id,
      payload: { workflow_run_id: run.id, workflow_id: workflow.id, error: err.message }
    });
  }
}

async function executeAction(opts: {
  db: any;
  workspaceId: string;
  action: WorkflowAction;
  triggerPayload: any;
  run: any;
}): Promise<{ changesetId?: string; notificationId?: string }> {
  const { db, workspaceId, action, triggerPayload, run } = opts;
  const result: { changesetId?: string; notificationId?: string } = {};

  switch (action.type) {
    case 'task.update': {
      const taskId = action.taskId ?? triggerPayload?.task_id ?? triggerPayload?.taskId;
      if (!taskId) throw new Error('No task ID for task.update action');

      const operations = [
        {
          type: 'task.update',
          taskId,
          patch: action.patch
        }
      ];

      const computedDiff = await computeDiff({ db, workspaceId, operations: operations as any });
      const policy = decidePolicy({
        actorType: 'system',
        actorScopes: ['read', 'write'],
        operations: operations as any
      });

      if (policy.decision === 'DENY') {
        throw new Error(`Policy denied: ${policy.reason}`);
      }

      const [cs] = await db
        .insert(changesets)
        .values({
          workspaceId,
          actorType: 'system',
          actorId: run.id,
          operations,
          computedDiff,
          riskScore: policy.riskScore,
          policyDecision: policy.decision,
          policyReason: policy.reason,
          status: policy.decision === 'REQUIRE_APPROVAL' ? 'requires_approval' : 'proposed'
        })
        .returning();

      result.changesetId = cs.id;

      // Auto-apply if allowed
      if (policy.decision === 'ALLOW') {
        // Apply the changeset (simplified - full apply would need transaction)
        await db
          .update(tasks)
          .set({
            ...action.patch,
            updatedAt: new Date(),
            version: sql`${tasks.version} + 1`
          })
          .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.id, taskId)));

        await db
          .update(changesets)
          .set({ status: 'applied', appliedAt: new Date() })
          .where(eq(changesets.id, cs.id));
      }
      break;
    }

    case 'task.create': {
      const taskId = crypto.randomUUID();
      const operations = [
        {
          type: 'task.create',
          task: {
            id: taskId,
            ...action.task,
            listId: action.task.listId ?? triggerPayload?.listId
          }
        }
      ];

      const computedDiff = await computeDiff({ db, workspaceId, operations: operations as any });
      const policy = decidePolicy({
        actorType: 'system',
        actorScopes: ['read', 'write'],
        operations: operations as any
      });

      if (policy.decision === 'DENY') {
        throw new Error(`Policy denied: ${policy.reason}`);
      }

      const [cs] = await db
        .insert(changesets)
        .values({
          workspaceId,
          actorType: 'system',
          actorId: run.id,
          operations,
          computedDiff,
          riskScore: policy.riskScore,
          policyDecision: policy.decision,
          policyReason: policy.reason,
          status: policy.decision === 'REQUIRE_APPROVAL' ? 'requires_approval' : 'proposed'
        })
        .returning();

      result.changesetId = cs.id;

      if (policy.decision === 'ALLOW') {
        // Get default list if not specified
        let listId = action.task.listId;
        if (!listId) {
          const [defaultList] = await db
            .select()
            .from(lists)
            .where(and(eq(lists.workspaceId, workspaceId), eq(lists.name, 'Inbox')))
            .limit(1);
          listId = defaultList?.id;
        }

        await db.insert(tasks).values({
          id: taskId,
          workspaceId,
          listId,
          createdBy: null,
          title: action.task.title,
          description: action.task.description ?? null,
          priority: (action.task.priority as any) ?? 'none',
          tags: action.task.tags ?? [],
          status: 'todo',
          version: 1,
          createdAt: new Date(),
          updatedAt: new Date()
        });

        await db
          .update(changesets)
          .set({ status: 'applied', appliedAt: new Date() })
          .where(eq(changesets.id, cs.id));
      }
      break;
    }

    case 'notification.create': {
      if (!shouldCreateNotificationType(action.notificationType)) {
        break;
      }
      const recipientUserId = typeof action.userId === 'string' && action.userId.trim() ? action.userId.trim() : null;
      if (!recipientUserId) {
        throw new Error(`workflow notification.create requires userId for type=${action.notificationType}`);
      }

      const [notif] = await db
        .insert(notifications)
        .values({
          workspaceId,
          type: action.notificationType,
          resourceType: 'workflow_run',
          resourceId: run.id,
          dedupeKey: `workflow:${run.id}:${Date.now()}`,
          payload: {
            message: action.message,
            workflow_id: run.workflowId,
            recipient_user_id: recipientUserId
          }
        })
        .returning();

      result.notificationId = notif.id;
      break;
    }

    case 'webhook.call': {
      const res = await fetch(action.url, {
        method: action.method ?? 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workflow_run_id: run.id,
          workflow_id: run.workflowId,
          trigger: triggerPayload,
          action_payload: action.payload
        }),
        signal: AbortSignal.timeout(10000)
      });

      if (!res.ok) {
        throw new Error(`Webhook call failed: HTTP ${res.status}`);
      }
      break;
    }

    default:
      throw new Error(`Unknown action type: ${(action as any).type}`);
  }

  return result;
}

// Tick function for time-based triggers (due_soon, overdue, schedule)
export async function tickWorkflowTimeTriggers(opts: {
  db: any;
  workspaceId: string;
}): Promise<{ triggered: number; runsCreated: number }> {
  const { db, workspaceId } = opts;
  const now = new Date();

  // Find workflows with time-based triggers
  const allWorkflows = await db
    .select()
    .from(workflows)
    .where(and(eq(workflows.workspaceId, workspaceId), eq(workflows.enabled, true)));

  let triggered = 0;
  let runsCreated = 0;

  for (const workflow of allWorkflows) {
    const trigger = workflow.trigger as WorkflowTrigger;

    // Handle due_soon trigger
    if (trigger.type === 'task.due_soon') {
      const minutesBefore = trigger.minutesBefore ?? 30;
      const fromTime = new Date(now.getTime() + (minutesBefore - 5) * 60 * 1000);
      const toTime = new Date(now.getTime() + (minutesBefore + 5) * 60 * 1000);

      const dueSoonTasks = await db
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.workspaceId, workspaceId),
            eq(tasks.status, 'todo'),
            isNotNull(tasks.dueAt),
            gte(tasks.dueAt, fromTime),
            lte(tasks.dueAt, toTime)
          )
        );

      for (const task of dueSoonTasks) {
        // Check if we already notified in the last hour (simplified dedup)
        const [existingRun] = await db
          .select()
          .from(workflowRuns)
          .where(
            and(
              eq(workflowRuns.workspaceId, workspaceId),
              eq(workflowRuns.workflowId, workflow.id),
              eq(workflowRuns.triggerEventType, 'task.due_soon'),
              gte(workflowRuns.startedAt, new Date(now.getTime() - 60 * 60 * 1000))
            )
          )
          .limit(1);

        if (existingRun) continue;

        triggered += 1;

        const [run] = await db
          .insert(workflowRuns)
          .values({
            workspaceId,
            workflowId: workflow.id,
            triggerEventType: 'task.due_soon',
            status: 'running'
          })
          .returning();

        runsCreated += 1;

        executeWorkflowActions({
          db,
          workspaceId,
          workflow,
          run,
          triggerPayload: { taskId: task.id, task }
        }).catch(console.error);
      }
    }

    // Handle overdue trigger
    if (trigger.type === 'task.overdue') {
      const overdueTasks = await db
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.workspaceId, workspaceId),
            eq(tasks.status, 'todo'),
            isNotNull(tasks.dueAt),
            lte(tasks.dueAt, now)
          )
        );

      for (const task of overdueTasks) {
        // Only notify once per day for overdue (simplified dedup)
        const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
        const [existingRun] = await db
          .select()
          .from(workflowRuns)
          .where(
            and(
              eq(workflowRuns.workspaceId, workspaceId),
              eq(workflowRuns.workflowId, workflow.id),
              eq(workflowRuns.triggerEventType, 'task.overdue'),
              gte(workflowRuns.startedAt, oneDayAgo)
            )
          )
          .limit(1);

        if (existingRun) continue;

        triggered += 1;

        const [run] = await db
          .insert(workflowRuns)
          .values({
            workspaceId,
            workflowId: workflow.id,
            triggerEventType: 'task.overdue',
            status: 'running'
          })
          .returning();

        runsCreated += 1;

        executeWorkflowActions({
          db,
          workspaceId,
          workflow,
          run,
          triggerPayload: { taskId: task.id, task }
        }).catch(console.error);
      }
    }
  }

  return { triggered, runsCreated };
}
