import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';

import { agents, outboxConsumers, outboxEvents, tasks } from '../db/schema.js';
import {
  resolveTaskOsBridgeSenderConfigFromEnv,
  sendTaskOsBridgeEvent,
  type TaskOsBridgeEvent
} from '../domain/taskos_bridge_sender.js';
import { incCounter, setGauge } from '../obs/metrics.js';

const BRIDGE_CONSUMER = 'agent_bridge';
type BridgeEventType = 'task.assigned' | 'task.unassigned' | 'task.created';
const BASE_TARGET_EVENT_TYPES: BridgeEventType[] = ['task.assigned', 'task.unassigned'];
const AGENT_BRIDGE_LOCK_KEY = BigInt('709977215553232203');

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

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tags = value
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry) => entry.length > 0);
  return tags.length > 0 ? tags : undefined;
}

async function ensureCursorRow(db: any, workspaceId: string) {
  const [row] = await db
    .select()
    .from(outboxConsumers)
    .where(and(eq(outboxConsumers.workspaceId, workspaceId), eq(outboxConsumers.consumer, BRIDGE_CONSUMER)))
    .limit(1);
  if (row) return row;

  const [ins] = await db
    .insert(outboxConsumers)
    .values({
      workspaceId,
      consumer: BRIDGE_CONSUMER,
      cursor: 0,
      attempts: 0,
      nextAttemptAt: new Date(),
      lastError: null,
      updatedAt: new Date()
    })
    .onConflictDoNothing()
    .returning();

  return (
    ins ?? row ?? {
      workspaceId,
      consumer: BRIDGE_CONSUMER,
      cursor: 0,
      attempts: 0,
      nextAttemptAt: new Date(),
      lastError: null,
      updatedAt: new Date()
    }
  );
}

async function resolveTaskSnapshot(db: any, workspaceId: string, taskId: string) {
  const [row] = await db
    .select({
      id: tasks.id,
      title: tasks.title,
      description: tasks.description,
      status: tasks.status,
      priority: tasks.priority,
      dueAt: tasks.dueAt,
      tags: tasks.tags,
      assigneeAgentId: tasks.assigneeAgentId
    })
    .from(tasks)
    .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.id, taskId)))
    .limit(1);

  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    description: row.description ?? undefined,
    status: row.status,
    priority: typeof row.priority === 'number' ? row.priority : undefined,
    dueAt: row.dueAt ? row.dueAt.toISOString() : null,
    tags: readTags(row.tags),
    assigneeAgentId: row.assigneeAgentId ?? undefined
  };
}

async function buildAgentBridgeEvent(db: any, outboxEvent: any): Promise<TaskOsBridgeEvent | null> {
  const payload = asRecord(outboxEvent.payload) ?? {};
  const payloadTask = asRecord(payload.task) ?? {};
  const taskId =
    readString(payload.task_id) ??
    readString(payload.taskId) ??
    readString(payloadTask.id) ??
    readString(outboxEvent.aggregateId);

  if (!taskId) return null;

  const assignmentType =
    readString(payload.assignment_type) ?? readString(payload.assignmentType) ?? undefined;
  let assigneeAgentId =
    readString(payload.assignee_agent_id) ??
    readString(payload.assigneeAgentId) ??
    readString(payloadTask.assignee_agent_id) ??
    readString(payloadTask.assigneeAgentId);

  let taskSnapshot:
    | {
        id: string;
        title?: string;
        description?: string;
        status?: string;
        priority?: number;
        dueAt?: string | null;
        tags?: string[];
        assigneeAgentId?: string;
      }
    | null = {
    id: taskId,
    title: readString(payloadTask.title),
    description: readString(payloadTask.description),
    status: readString(payloadTask.status),
    priority: readNumber(payloadTask.priority),
    dueAt: readString(payloadTask.dueAt),
    tags: readTags(payloadTask.tags),
    assigneeAgentId: readString(payloadTask.assigneeAgentId)
  };

  const needTaskLookup =
    !taskSnapshot.title || !taskSnapshot.status || (outboxEvent.eventType === 'task.assigned' && !assigneeAgentId);
  if (needTaskLookup) {
    const fromDb = await resolveTaskSnapshot(db, outboxEvent.workspaceId, taskId);
    if (fromDb) {
      taskSnapshot = {
        id: fromDb.id,
        title: fromDb.title,
        description: fromDb.description,
        status: fromDb.status,
        priority: fromDb.priority,
        dueAt: fromDb.dueAt,
        tags: fromDb.tags,
        assigneeAgentId: fromDb.assigneeAgentId
      };
      assigneeAgentId = assigneeAgentId ?? fromDb.assigneeAgentId ?? undefined;
    }
  }

  if (outboxEvent.eventType === 'task.assigned' && !assigneeAgentId) {
    return null;
  }

  const eventType = outboxEvent.eventType as BridgeEventType;
  const eventId = `outbox:${outboxEvent.workspaceId}:${outboxEvent.id}`;
  const timestamp =
    outboxEvent.createdAt instanceof Date
      ? outboxEvent.createdAt.toISOString()
      : new Date().toISOString();

  return {
    eventType,
    eventId,
    timestamp,
    workspaceId: outboxEvent.workspaceId,
    data: {
      taskId,
      task_id: taskId,
      task: taskSnapshot ?? { id: taskId },
      assigneeAgentId,
      assignee_agent_id: assigneeAgentId,
      assignmentType,
      assignment_type: assignmentType
    }
  };
}

export function startOutboxAgentBridgeWorker(opts: {
  db: any;
  intervalMs?: number;
  batchSize?: number;
  log?: (obj: any, msg: string) => void;
}) {
  const intervalMs = Math.max(1_000, Number(opts.intervalMs ?? 5_000));
  const batchSize = Math.max(1, Math.min(500, Number(opts.batchSize ?? 100)));

  let stopped = false;
  let running = false;

  async function runOnce() {
    if (stopped || running) return;
    running = true;
    try {
      const senderConfig = resolveTaskOsBridgeSenderConfigFromEnv();
      if (!senderConfig) return;

      const locked = await tryAdvisoryLock(opts.db, AGENT_BRIDGE_LOCK_KEY);
      if (!locked) return;

      try {
        const wsRows = await opts.db
          .select({ workspaceId: agents.workspaceId })
          .from(agents)
          .where(eq(agents.status, 'active'))
          .groupBy(agents.workspaceId)
          .limit(200);

        const now = new Date();
        for (const row of wsRows as any[]) {
          const workspaceId = row.workspaceId as string;
          const cursorRow: any = await ensureCursorRow(opts.db, workspaceId);
          if (cursorRow.nextAttemptAt && new Date(cursorRow.nextAttemptAt).getTime() > now.getTime()) continue;

          const cursor = Number(cursorRow.cursor ?? 0);
          const targetEventTypes: BridgeEventType[] = senderConfig.includeTaskCreated
            ? [...BASE_TARGET_EVENT_TYPES, 'task.created']
            : [...BASE_TARGET_EVENT_TYPES];
          const events = await opts.db
            .select()
            .from(outboxEvents)
            .where(
              and(
                eq(outboxEvents.workspaceId, workspaceId),
                gt(outboxEvents.id, cursor),
                inArray(outboxEvents.eventType, targetEventTypes as unknown as string[])
              )
            )
            .orderBy(asc(outboxEvents.id))
            .limit(batchSize);

          if (!events.length) continue;

          let lastId = cursor;
          let retryableError: string | null = null;

          for (const event of events as any[]) {
            const outbound = await buildAgentBridgeEvent(opts.db, event);
            if (!outbound) {
              lastId = Number(event.id);
              continue;
            }

            const result = await sendTaskOsBridgeEvent({
              config: senderConfig,
              event: outbound
            });

            if (result.success) {
              lastId = Number(event.id);
              incCounter('task_os_outbox_processed_total', { consumer: BRIDGE_CONSUMER, event_type: event.eventType }, 1);
              continue;
            }

            if (!result.retryable) {
              lastId = Number(event.id);
              incCounter('task_os_outbox_errors_total', { consumer: BRIDGE_CONSUMER, kind: 'non_retryable' }, 1);
              if (opts.log) {
                opts.log(
                  {
                    workspace_id: workspaceId,
                    outbox_id: event.id,
                    event_type: event.eventType,
                    error: result.error
                  },
                  'outbox.agent_bridge.drop_non_retryable'
                );
              }
              continue;
            }

            retryableError = result.error ?? 'bridge dispatch failed';
            break;
          }

          if (retryableError) {
            const attempts = Number(cursorRow.attempts ?? 0) + 1;
            const nextAttemptAt = new Date(Date.now() + backoffMs(attempts));
            await opts.db
              .update(outboxConsumers)
              .set({
                cursor: lastId,
                attempts,
                lastError: retryableError,
                nextAttemptAt,
                updatedAt: new Date()
              })
              .where(and(eq(outboxConsumers.workspaceId, workspaceId), eq(outboxConsumers.consumer, BRIDGE_CONSUMER)));
            incCounter('task_os_outbox_errors_total', { consumer: BRIDGE_CONSUMER, kind: 'retryable' }, 1);
            if (opts.log) {
              opts.log(
                { workspace_id: workspaceId, cursor: lastId, attempts, err: retryableError },
                'outbox.agent_bridge.error'
              );
            }
            continue;
          }

          await opts.db
            .update(outboxConsumers)
            .set({
              cursor: lastId,
              attempts: 0,
              lastError: null,
              nextAttemptAt: new Date(),
              updatedAt: new Date()
            })
            .where(and(eq(outboxConsumers.workspaceId, workspaceId), eq(outboxConsumers.consumer, BRIDGE_CONSUMER)));

          setGauge('task_os_outbox_agent_bridge_cursor', lastId);
          if (opts.log) {
            opts.log({ workspace_id: workspaceId, cursor: lastId }, 'outbox.agent_bridge.processed');
          }
        }
      } finally {
        await advisoryUnlock(opts.db, AGENT_BRIDGE_LOCK_KEY);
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
