import { setTimeout as delay } from "node:timers/promises";
import type { PluginLogger } from "openclaw/plugin-sdk";
import { TaskOsClient, type TaskOsAgentTaskRow, type TaskOsWorkspaceMember } from "../taskos-client.js";
import { resolveDispatchProfile } from "../dispatch-preflight.js";
import type { ResolvedTaskOsBridgeConfig } from "../types.js";

type TaskAssignmentEvent = {
  eventType?: string;
  eventId?: string;
  workspaceId?: string;
  taskId: string;
  title?: string;
  description?: string;
  status?: string;
  priority?: number;
  dueAt?: string;
  tags?: string[];
  notifyUserId?: string;
  assigneeAgentId?: string;
  assignmentType?: string;
};

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const normalized = value
    .map((entry) => readString(entry))
    .filter((entry): entry is string => Boolean(entry));
  return normalized.length > 0 ? normalized : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function extractTaskAssignmentEvent(payload: unknown): TaskAssignmentEvent | null {
  const root = asRecord(payload) ?? {};
  const task = asRecord(root.task) ?? {};
  const taskId = readString(root.task_id) ?? readString(root.taskId) ?? readString(task.id);
  if (!taskId) return null;

  return {
    eventType: readString(root.event_type) ?? readString(root.eventType) ?? "task.assigned",
    eventId: readString(root.event_id) ?? readString(root.eventId) ?? readString(root.id),
    workspaceId: readString(root.workspace_id) ?? readString(root.workspaceId) ?? readString(task.workspace_id) ?? readString(task.workspaceId),
    taskId,
    title: readString(task.title) ?? readString(root.title),
    description: readString(task.description) ?? readString(root.description),
    status: readString(task.status) ?? readString(root.status),
    priority: readNumber(task.priority) ?? readNumber(root.priority),
    dueAt: readString(task.dueAt) ?? readString(root.dueAt),
    tags: readStringArray(task.tags) ?? readStringArray(root.tags),
    notifyUserId:
      readString(root.notify_user_id) ??
      readString(root.notifyUserId) ??
      readString(task.notify_user_id) ??
      readString(task.notifyUserId),
    assigneeAgentId:
      readString(root.assignee_agent_id) ??
      readString(root.assigneeAgentId) ??
      readString(task.assignee_agent_id) ??
      readString(task.assigneeAgentId),
    assignmentType: readString(root.assignment_type) ?? readString(root.assignmentType)
  };
}

function subscribedEventTypes(config: ResolvedTaskOsBridgeConfig): string[] {
  if (config.bridgeTaskCreated) {
    return ["task.assigned", "task.created", "task.completed"];
  }
  return ["task.assigned", "task.completed"];
}

function resolveDispatchAgentId(
  config: ResolvedTaskOsBridgeConfig,
  event: TaskAssignmentEvent
): string | undefined {
  if (event.assigneeAgentId) return event.assigneeAgentId;
  if (config.dispatchUnassignedEvents && config.defaultAgentId) return config.defaultAgentId;
  return undefined;
}

function isNotificationLikeTask(event: TaskAssignmentEvent): boolean {
  const haystack = `${event.title ?? ""}\n${event.description ?? ""}`.toLowerCase();
  return /(通知|提醒|告诉|告知|发消息|发送消息|私信|message|notify|ping|dm)/i.test(haystack);
}

function findMentionedWorkspaceMembers(event: TaskAssignmentEvent, members: TaskOsWorkspaceMember[]): string[] {
  const haystack = `${event.title ?? ""}\n${event.description ?? ""}`.toLowerCase();
  const matches = members
    .map((member) => {
      const displayName = readString(member.user?.displayName);
      const feishuOpenId = readString(member.user?.feishuOpenId);
      if (!displayName || !feishuOpenId) return null;
      return haystack.includes(displayName.toLowerCase()) ? `${displayName} => ${feishuOpenId}` : null;
    })
    .filter((entry): entry is string => Boolean(entry));
  return Array.from(new Set(matches));
}

function formatWorkspaceDirectory(members: TaskOsWorkspaceMember[]): string {
  const lines = members
    .map((member) => {
      const displayName = readString(member.user?.displayName) ?? readString(member.user?.email);
      const feishuOpenId = readString(member.user?.feishuOpenId);
      if (!displayName || !feishuOpenId) return null;
      const email = readString(member.user?.email);
      return `- ${displayName}${email ? ` | email=${email}` : ""} | feishuOpenId=${feishuOpenId}`;
    })
    .filter((entry): entry is string => Boolean(entry));
  return lines.length > 0 ? lines.join("\n") : "No workspace members currently have a Feishu open_id on record.";
}

function resolveNotifyTargetLine(event: TaskAssignmentEvent, members: TaskOsWorkspaceMember[]): string | undefined {
  if (!event.notifyUserId) return undefined;
  const matched = members.find((member) => readString(member.user?.id) === event.notifyUserId);
  if (!matched) {
    return `NotifyTarget: userId=${event.notifyUserId} (not found in workspace members)`;
  }
  const displayName = readString(matched.user?.displayName) ?? readString(matched.user?.email) ?? matched.user?.id;
  const feishuOpenId = readString(matched.user?.feishuOpenId);
  return feishuOpenId
    ? `NotifyTarget: ${displayName} | userId=${matched.user?.id} | feishuOpenId=${feishuOpenId}`
    : `NotifyTarget: ${displayName} | userId=${matched.user?.id} | feishuOpenId=missing`;
}

async function buildAssignmentMessage(params: {
  event: TaskAssignmentEvent;
  taskOsClient: TaskOsClient;
  logger: PluginLogger;
}): Promise<string> {
  const { event, taskOsClient, logger } = params;
  const normalizedEventType = (event.eventType ?? "").trim().toLowerCase();
  const isCompletionEvent = normalizedEventType === "task.completed";
  const lines = [
    isCompletionEvent
      ? "Task OS reported this task as completed. This run is for completion notification only."
      : "Task OS assigned you a task. Please execute it and keep progress synced.",
    "Do not claim an external message was sent unless the corresponding messaging tool actually succeeded.",
    "If user lookup, authorization, or delivery fails, report the failure plainly and leave the task incomplete.",
    "If you use generic message send, set channel=feishu and target/to=<feishuOpenId>. Never omit channel or target.",
    "For Task OS relay tasks, send notifications only through Feishu. Do not use telegram or imessage.",
    "Prefer the generic `message` tool with channel=feishu and target=<open_id> as the primary delivery path.",
    "If feishu_im_user_message returns need_user_authorization, immediately fallback to the generic `message` tool and continue.",
    "Never use shell commands like `taskos ...` for status sync in this run.",
    "Use Task OS tools directly: `taskos_task_update` for assignment state and `taskos_task_mark`/`taskos_task_update` for task status.",
    `EventType: ${event.eventType ?? "task.assigned"}`,
    `TaskId: ${event.taskId}`,
    event.title ? `Title: ${event.title}` : "",
    event.description ? `Description: ${event.description}` : "",
    event.status ? `Status: ${event.status}` : "",
    typeof event.priority === "number" ? `Priority: ${event.priority}` : "",
    event.dueAt ? `DueAt: ${event.dueAt}` : "",
    event.tags && event.tags.length > 0 ? `Tags: ${event.tags.join(", ")}` : "",
    event.notifyUserId ? `NotifyUserId: ${event.notifyUserId}` : "",
    event.assignmentType ? `AssignmentType: ${event.assignmentType}` : "",
    isCompletionEvent
      ? "Do not change task status in this run. Only handle completion notification."
      : "Use taskos_task_update to report state changes when needed."
  ];

  if (event.workspaceId && (isNotificationLikeTask(event) || Boolean(event.notifyUserId))) {
    try {
      const response = await taskOsClient.getWorkspaceMembers();
      const resolvedRecipients = findMentionedWorkspaceMembers(event, response.members);
      const notifyTargetLine = resolveNotifyTargetLine(event, response.members);
      lines.push(
        "",
        resolvedRecipients.length > 0 ? `Resolved workspace recipients: ${resolvedRecipients.join(", ")}` : "",
        notifyTargetLine ?? "",
        "Workspace member Feishu directory:",
        formatWorkspaceDirectory(response.members),
        "For workspace members listed with a feishuOpenId, send Feishu messages directly with that open_id.",
        "When this task is blocked or completed, notify NotifyTarget first if present.",
        "Do not use name search for listed workspace members. If the intended recipient has no feishuOpenId in this directory, stop and report that Task OS member data is incomplete."
      );
    } catch (error) {
      logger.warn(`taskos-bridge failed to load workspace members for taskId=${event.taskId}: ${String(error)}`);
      lines.push(
        "",
        "Workspace member Feishu directory: unavailable.",
        "If this task depends on notifying a workspace member, stop and report the missing Feishu directory instead of guessing by name."
      );
    }
  }

  return lines.filter(Boolean).join("\n");
}

async function dispatchToOpenClawAgent(params: {
  config: ResolvedTaskOsBridgeConfig;
  event: TaskAssignmentEvent;
  assigneeAgentId: string;
  taskOsClient: TaskOsClient;
  logger: PluginLogger;
}): Promise<number> {
  const { config, event, assigneeAgentId, taskOsClient, logger } = params;
  const dispatchProfile = resolveDispatchProfile(config);
  const payload: Record<string, unknown> = {
    message: await buildAssignmentMessage({ event, taskOsClient, logger }),
    name: config.openclawAgentName,
    agentId: assigneeAgentId,
    wakeMode: "now",
    deliver: config.deliverAgentReply,
    provider: dispatchProfile.provider,
    model: dispatchProfile.model,
    providerOverride: dispatchProfile.provider,
    modelOverride: dispatchProfile.model
  };

  if (config.syncAgentOutcome) payload.sessionKey = `${config.sessionPrefix}assignment:${event.taskId}`;
  if (config.deliverChannel) payload.channel = config.deliverChannel;
  if (config.deliverTo) payload.to = config.deliverTo;
  if (config.agentThinking) payload.thinking = config.agentThinking;
  if (typeof config.agentTimeoutSeconds === "number") payload.timeoutSeconds = config.agentTimeoutSeconds;

  const response = await fetch(config.openclawAgentHookUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.openclawAgentHookToken as string}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`openclaw hook dispatch failed (${response.status}): ${text}`);
  }
  return response.status;
}

async function markDispatchFailed(params: {
  config: ResolvedTaskOsBridgeConfig;
  taskOsClient: TaskOsClient;
  taskId: string;
  assigneeAgentId: string;
  reason: string;
  logger: PluginLogger;
}): Promise<void> {
  const { config, taskOsClient, taskId, assigneeAgentId, reason, logger } = params;
  if (!config.agentApiToken) return;
  try {
    await taskOsClient.updateAgentTask({
      taskId,
      state: "failed",
      notes: `Dispatch rejected before run for agent "${assigneeAgentId}": ${reason}`
    });
  } catch (error) {
    logger.warn(`taskos-bridge failed to sync failed-state for taskId=${taskId}: ${String(error)}`);
  }
}

function parseEventStreamChunk(
  buffer: string,
  onMessage: (message: { id?: number; event?: string; data?: string }) => void
): string {
  let working = buffer;
  while (true) {
    const boundary = working.indexOf("\n\n");
    if (boundary < 0) break;
    const raw = working.slice(0, boundary);
    working = working.slice(boundary + 2);
    const lines = raw.split("\n");
    let id: number | undefined;
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("id:")) {
        const parsed = Number(line.slice(3).trim());
        if (Number.isFinite(parsed)) id = parsed;
      } else if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    onMessage({ id, event, data: dataLines.length ? dataLines.join("\n") : undefined });
  }
  return working;
}

async function bootstrapCursorToLatest(params: {
  config: ResolvedTaskOsBridgeConfig;
  logger: PluginLogger;
  token: string;
  eventTypes: string[];
  cursor: number;
}): Promise<number> {
  const { config, logger, token, eventTypes } = params;
  let cursor = Math.max(0, params.cursor);
  let loops = 0;

  while (loops < 200) {
    const url = new URL(`${config.baseUrl}/sync/feed`);
    url.searchParams.set("cursor", String(cursor));
    url.searchParams.set("limit", "1000");
    url.searchParams.set("types", eventTypes.join(","));

    const response = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json"
      }
    });
    if (!response.ok) {
      throw new Error(`sync/feed bootstrap failed: ${response.status}`);
    }

    const payload = (await response.json()) as { next_cursor?: unknown; has_more?: unknown };
    const nextCursor =
      typeof payload.next_cursor === "number" && Number.isFinite(payload.next_cursor)
        ? payload.next_cursor
        : cursor;
    const hasMore = payload.has_more === true;
    cursor = Math.max(cursor, nextCursor);
    loops += 1;
    if (!hasMore) break;
  }

  logger.info(`taskos-bridge bootstrapped events cursor=${cursor}`);
  return cursor;
}

function normalizeOutstandingEvent(taskRow: TaskOsAgentTaskRow): TaskAssignmentEvent | null {
  const task = taskRow.task;
  const taskId = readString(task?.id);
  if (!taskId) return null;

  return {
    eventType: "task.assigned",
    taskId,
    title: readString(task?.title),
    description: readString(task?.description),
    status: readString(task?.status),
    priority: readNumber(task?.priority),
    dueAt: readString(task?.dueAt),
    tags: readStringArray(task?.tags),
    notifyUserId: readString(task?.notifyUserId) ?? readString(task?.notify_user_id),
    assigneeAgentId: readString(task?.assigneeAgentId) ?? readString(task?.assignee_agent_id),
    assignmentType: readString(taskRow.assignmentType)
  };
}

function shouldRecoverOutstandingTask(taskRow: TaskOsAgentTaskRow): boolean {
  const status = readString(taskRow.task?.status)?.toLowerCase();
  if (!status) return true;
  return status !== "done" && status !== "cancelled";
}

async function recoverOutstandingAssignments(params: {
  config: ResolvedTaskOsBridgeConfig;
  logger: PluginLogger;
  taskOsClient: TaskOsClient;
}): Promise<void> {
  const { config, logger, taskOsClient } = params;
  if (!config.agentApiToken) return;

  const states: Array<"pending" | "in_progress"> = ["pending", "in_progress"];
  for (const state of states) {
    let rows: TaskOsAgentTaskRow[] = [];
    try {
      const response = await taskOsClient.listAgentTasks(state, 100);
      rows = Array.isArray(response.tasks) ? response.tasks : [];
    } catch (error) {
      logger.warn(`taskos-bridge outstanding recovery skipped for state=${state}: ${String(error)}`);
      continue;
    }

    for (const row of rows) {
      if (!shouldRecoverOutstandingTask(row)) continue;
      const event = normalizeOutstandingEvent(row);
      if (!event) continue;
      const assigneeAgentId = resolveDispatchAgentId(config, event);
      if (!assigneeAgentId) continue;
      try {
        await dispatchToOpenClawAgent({ config, event, assigneeAgentId, taskOsClient, logger });
        logger.info(`taskos-bridge recovered outstanding ${state} taskId=${event.taskId}`);
      } catch (error) {
        await markDispatchFailed({
          config,
          taskOsClient,
          taskId: event.taskId,
          assigneeAgentId,
          reason: String(error),
          logger
        });
        logger.warn(`taskos-bridge outstanding dispatch failed taskId=${event.taskId}: ${String(error)}`);
      }
    }
  }
}

export function startTaskOsEventsPoller(params: {
  config: ResolvedTaskOsBridgeConfig;
  logger: PluginLogger;
}): void {
  const { config, logger } = params;
  const eventTypes = subscribedEventTypes(config);
  const acceptedEventTypes = new Set(eventTypes);
  if (!config.eventsBridgeEnabled) {
    logger.info("taskos-bridge events poller disabled by config.eventsBridgeEnabled=false");
    return;
  }
  if (!config.openclawAgentHookToken) {
    logger.warn("taskos-bridge events poller skipped: missing openclawAgentHookToken");
    return;
  }
  const taskOsToken = config.eventsAuthToken ?? config.agentApiToken ?? config.apiToken;
  if (!taskOsToken) {
    logger.warn("taskos-bridge events poller skipped: missing eventsAuthToken/agentApiToken/apiToken");
    return;
  }

  const taskOsClient = new TaskOsClient(config);
  const seen = new Set<string>();
  let cursor = config.eventsStartCursor;

  const loop = async () => {
    if (cursor <= 0) {
      try {
        cursor = await bootstrapCursorToLatest({
          config,
          logger,
          token: taskOsToken,
          eventTypes,
          cursor
        });
      } catch (error) {
        logger.warn(`taskos-bridge bootstrap cursor failed: ${String(error)}`);
      }
    }
    await recoverOutstandingAssignments({ config, logger, taskOsClient });

    while (true) {
      const controller = new AbortController();
      const watchdog = setTimeout(() => {
        controller.abort(new Error("events heartbeat timeout"));
      }, config.eventsHeartbeatSeconds * 1000);
      let buffer = "";
      try {
        const url = new URL(`${config.baseUrl}/events`);
        url.searchParams.set("types", eventTypes.join(","));
        if (cursor > 0) url.searchParams.set("cursor", String(cursor));

        const response = await fetch(url, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${taskOsToken}`,
            Accept: "text/event-stream"
          },
          signal: controller.signal
        });
        if (!response.ok || !response.body) {
          throw new Error(`events stream failed: ${response.status}`);
        }
        logger.info(`taskos-bridge events connected cursor=${cursor}`);

        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          clearTimeout(watchdog);
          buffer += Buffer.from(value).toString("utf8").replace(/\r\n/g, "\n");
          buffer = parseEventStreamChunk(buffer, (message) => {
            if (typeof message.id === "number") cursor = Math.max(cursor, message.id);
            const eventType = message.event ?? "";
            if (eventType && !acceptedEventTypes.has(eventType)) return;
            if (!message.data) return;
            const dedupeKey = `${message.id ?? "none"}:${message.data}`;
            if (seen.has(dedupeKey)) return;
            seen.add(dedupeKey);
            if (seen.size > 5000) {
              const first = seen.values().next().value;
              if (typeof first === "string") seen.delete(first);
            }

            (async () => {
              let parsed: unknown;
              try {
                parsed = JSON.parse(message.data as string);
              } catch {
                return;
              }
              const parsedRecord = asRecord(parsed);
              if (parsedRecord && !readString(parsedRecord.eventType) && !readString(parsedRecord.event_type)) {
                if (eventType) {
                  parsedRecord.eventType = eventType;
                }
              }
              const event = extractTaskAssignmentEvent(parsed);
              if (!event) return;
              const assigneeAgentId = resolveDispatchAgentId(config, event);
              if (!assigneeAgentId) {
                logger.info(
                  `taskos-bridge skipped unassigned event taskId=${event.taskId} eventType=${event.eventType ?? "unknown"}`
                );
                return;
              }
              try {
                await dispatchToOpenClawAgent({ config, event, assigneeAgentId, taskOsClient, logger });
                const normalizedEventType = (event.eventType ?? "").trim().toLowerCase();
                const shouldSyncInProgress =
                  normalizedEventType === "task.assigned" || normalizedEventType === "task.created";
                if (shouldSyncInProgress && config.syncAssignmentDispatchState && config.agentApiToken) {
                  taskOsClient
                    .updateAgentTask({
                      taskId: event.taskId,
                      state: "in_progress",
                      notes: `Dispatched to OpenClaw agent "${assigneeAgentId}" from Task OS events stream (${event.eventType ?? "unknown"}).`
                    })
                    .catch((error) => {
                      logger.warn(
                        `taskos-bridge failed to sync in_progress from events for taskId=${event.taskId}: ${String(error)}`
                      );
                    });
                }
              } catch (error) {
                await markDispatchFailed({
                  config,
                  taskOsClient,
                  taskId: event.taskId,
                  assigneeAgentId,
                  reason: String(error),
                  logger
                });
                logger.warn(
                  `taskos-bridge events dispatch failed taskId=${event.taskId}: ${String(error)}`
                );
              }
            })().catch(() => {});
          });
        }
      } catch (error) {
        logger.warn(`taskos-bridge events loop reconnecting: ${String(error)}`);
      } finally {
        clearTimeout(watchdog);
        controller.abort();
      }
      await delay(config.eventsHeartbeatSeconds * 1000);
    }
  };

  loop().catch((error) => {
    logger.warn(`taskos-bridge events poller stopped unexpectedly: ${String(error)}`);
  });
}
