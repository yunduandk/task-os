import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  assertInboundWebhookConfigured,
  assertOpenClawHookConfigured
} from "../config.js";
import { TaskOsClient, type TaskOsWorkspaceMember } from "../taskos-client.js";
import type { PluginLogger } from "openclaw/plugin-sdk";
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

const seenEventAt = new Map<string, number>();

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const normalized = value
    .map((entry) => readString(entry))
    .filter((entry): entry is string => Boolean(entry));
  return normalized.length > 0 ? normalized : undefined;
}

function readNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return value;
}

function normalizeToken(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.toLowerCase().startsWith("bearer ")) {
    return trimmed.slice("bearer ".length).trim();
  }
  return trimmed;
}

function safeEqualSecret(leftRaw: string, rightRaw: string): boolean {
  const left = normalizeToken(leftRaw);
  const right = normalizeToken(rightRaw);
  if (!left || !right) {
    return false;
  }
  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");
  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }
  return timingSafeEqual(leftBuffer, rightBuffer);
}

function safeEqualRaw(leftRaw: string, rightRaw: string): boolean {
  if (!leftRaw || !rightRaw) {
    return false;
  }
  const leftBuffer = Buffer.from(leftRaw, "utf8");
  const rightBuffer = Buffer.from(rightRaw, "utf8");
  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }
  return timingSafeEqual(leftBuffer, rightBuffer);
}

function readSingleHeader(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseSignatureHeader(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("sha256=")) {
    return trimmed.slice("sha256=".length).trim();
  }
  return trimmed;
}

function verifyTaskOsSignature(params: {
  secret: string;
  timestamp: string | undefined;
  signatureHeader: string | undefined;
  body: string;
  maxSkewSeconds: number;
}): { ok: true } | { ok: false; reason: string } {
  const timestamp = params.timestamp?.trim();
  if (!timestamp) {
    return { ok: false, reason: "missing timestamp header" };
  }

  const signedAtMs = Date.parse(timestamp);
  if (!Number.isFinite(signedAtMs)) {
    return { ok: false, reason: "invalid timestamp header" };
  }

  const nowMs = Date.now();
  const skewMs = Math.abs(nowMs - signedAtMs);
  if (skewMs > params.maxSkewSeconds * 1000) {
    return { ok: false, reason: "timestamp skew too large" };
  }

  const receivedSignature = parseSignatureHeader(params.signatureHeader);
  if (!receivedSignature) {
    return { ok: false, reason: "missing signature header" };
  }

  const expected = createHmac("sha256", params.secret)
    .update(`${timestamp}.${params.body}`)
    .digest("hex");

  if (!safeEqualRaw(receivedSignature, expected)) {
    return { ok: false, reason: "signature mismatch" };
  }

  return { ok: true };
}

function readInboundToken(req: IncomingMessage): string {
  const authHeader = req.headers.authorization;
  const authValue = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (typeof authValue === "string" && authValue.trim().length > 0) {
    return authValue;
  }
  const taskOsHeader = req.headers["x-taskos-bridge-token"];
  const taskOsValue = Array.isArray(taskOsHeader) ? taskOsHeader[0] : taskOsHeader;
  return typeof taskOsValue === "string" ? taskOsValue : "";
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  if (!res.headersSent) {
    res.statusCode = statusCode;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
  }
  res.end(JSON.stringify(payload));
}

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > maxBytes) {
      throw new Error("payload_too_large");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function extractTaskAssignmentEvent(payload: unknown): TaskAssignmentEvent | null {
  const root = asRecord(payload) ?? {};
  const data = asRecord(root.data) ?? {};
  const taskObject = asRecord(data.task) ?? asRecord(root.task) ?? {};

  const taskId =
    readString(data.task_id) ??
    readString(data.taskId) ??
    readString(root.task_id) ??
    readString(root.taskId) ??
    readString(taskObject.id);

  if (!taskId) {
    return null;
  }

  const assigneeAgentId =
    readString(data.assignee_agent_id) ??
    readString(data.assigneeAgentId) ??
    readString(data.agent_id) ??
    readString(data.agentId) ??
    readString(root.assignee_agent_id) ??
    readString(root.assigneeAgentId) ??
    readString(root.agent_id) ??
    readString(root.agentId) ??
    readString(taskObject.assignee_agent_id) ??
    readString(taskObject.assigneeAgentId);

  return {
    eventType: readString(root.eventType) ?? readString(root.event_type) ?? readString(root.event),
    eventId: readString(root.eventId) ?? readString(root.event_id) ?? readString(root.id),
    workspaceId:
      readString(data.workspace_id) ??
      readString(data.workspaceId) ??
      readString(root.workspace_id) ??
      readString(root.workspaceId) ??
      readString(taskObject.workspace_id) ??
      readString(taskObject.workspaceId),
    taskId,
    title: readString(taskObject.title) ?? readString(data.title) ?? readString(root.title),
    description:
      readString(taskObject.description) ??
      readString(data.description) ??
      readString(root.description),
    status: readString(taskObject.status) ?? readString(data.status) ?? readString(root.status),
    priority:
      readNumber(taskObject.priority) ?? readNumber(data.priority) ?? readNumber(root.priority),
    dueAt: readString(taskObject.dueAt) ?? readString(data.dueAt) ?? readString(root.dueAt),
    tags: readStringArray(taskObject.tags) ?? readStringArray(data.tags) ?? readStringArray(root.tags),
    notifyUserId:
      readString(data.notify_user_id) ??
      readString(data.notifyUserId) ??
      readString(root.notify_user_id) ??
      readString(root.notifyUserId) ??
      readString(taskObject.notify_user_id) ??
      readString(taskObject.notifyUserId),
    assigneeAgentId,
    assignmentType:
      readString(data.assignment_type) ??
      readString(data.assignmentType) ??
      readString(root.assignment_type) ??
      readString(root.assignmentType)
  };
}

function shouldAcceptEventType(config: ResolvedTaskOsBridgeConfig, eventType?: string): boolean {
  if (config.acceptEventTypes.length === 0) {
    return true;
  }
  const normalized = (eventType ?? "").trim().toLowerCase();
  return config.acceptEventTypes.some((entry) => entry.toLowerCase() === normalized);
}

function resolveDispatchAgentId(
  config: ResolvedTaskOsBridgeConfig,
  event: TaskAssignmentEvent
): string | undefined {
  if (event.assigneeAgentId) return event.assigneeAgentId;
  if (config.dispatchUnassignedEvents && config.defaultAgentId) return config.defaultAgentId;
  return undefined;
}

function pruneSeenEvents(nowMs: number, ttlMs: number): void {
  for (const [key, timestamp] of seenEventAt.entries()) {
    if (nowMs - timestamp > ttlMs) {
      seenEventAt.delete(key);
    }
  }
}

function isDuplicateEvent(key: string, ttlMs: number): boolean {
  const nowMs = Date.now();
  pruneSeenEvents(nowMs, ttlMs);
  const previous = seenEventAt.get(key);
  if (typeof previous === "number" && nowMs - previous <= ttlMs) {
    return true;
  }
  seenEventAt.set(key, nowMs);
  return false;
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
}): Promise<{ status: number; body: unknown }> {
  const { config, event, assigneeAgentId, taskOsClient, logger } = params;
  assertOpenClawHookConfigured(config);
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

  if (config.syncAgentOutcome) {
    payload.sessionKey = `${config.sessionPrefix}assignment:${event.taskId}`;
  }

  if (config.deliverChannel) {
    payload.channel = config.deliverChannel;
  }
  if (config.deliverTo) {
    payload.to = config.deliverTo;
  }
  if (config.agentThinking) {
    payload.thinking = config.agentThinking;
  }
  if (typeof config.agentTimeoutSeconds === "number") {
    payload.timeoutSeconds = config.agentTimeoutSeconds;
  }

  const response = await fetch(config.openclawAgentHookUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.openclawAgentHookToken as string}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  const text = await response.text();
  let body: unknown = null;
  if (text.trim().length > 0) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = text;
    }
  }

  if (!response.ok) {
    const suffix =
      typeof body === "string"
        ? body
        : typeof body === "object" && body !== null && "message" in body
          ? String((body as { message?: unknown }).message ?? "")
          : "";
    throw new Error(
      `openclaw hook dispatch failed (${response.status})${suffix ? `: ${suffix}` : ""}`
    );
  }

  return { status: response.status, body };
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

export function createTaskOsAssignedWebhookHandler(params: {
  config: ResolvedTaskOsBridgeConfig;
  logger: PluginLogger;
}) {
  const taskOsClient = new TaskOsClient(params.config);

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    if ((req.method ?? "GET").toUpperCase() !== "POST") {
      res.statusCode = 405;
      res.setHeader("Allow", "POST");
      res.end("Method Not Allowed");
      return true;
    }

    try {
      assertInboundWebhookConfigured(params.config);
    } catch (error) {
      sendJson(res, 503, { ok: false, error: String(error) });
      return true;
    }

    const inboundToken = readInboundToken(req);
    if (!safeEqualSecret(inboundToken, params.config.inboundToken as string)) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return true;
    }

    let rawBody = "";
    try {
      rawBody = await readRequestBody(req, params.config.inboundMaxBodyBytes);
    } catch (error) {
      const code =
        error instanceof Error && error.message === "payload_too_large" ? 413 : 400;
      sendJson(res, code, { ok: false, error: code === 413 ? "payload too large" : "invalid body" });
      return true;
    }

    if (params.config.inboundSignatureSecret) {
      const signatureCheck = verifyTaskOsSignature({
        secret: params.config.inboundSignatureSecret,
        timestamp: readSingleHeader(req, "x-taskos-timestamp"),
        signatureHeader: readSingleHeader(req, "x-taskos-signature"),
        body: rawBody,
        maxSkewSeconds: params.config.inboundSignatureMaxSkewSeconds
      });
      if (!signatureCheck.ok) {
        params.logger.warn(`taskos-bridge inbound signature rejected: ${signatureCheck.reason}`);
        sendJson(res, 401, { ok: false, error: `invalid signature: ${signatureCheck.reason}` });
        return true;
      }
    }

    let payload: unknown;
    try {
      payload = rawBody.trim().length === 0 ? {} : (JSON.parse(rawBody) as unknown);
    } catch {
      sendJson(res, 400, { ok: false, error: "invalid json" });
      return true;
    }

    const event = extractTaskAssignmentEvent(payload);
    if (!event) {
      sendJson(res, 400, { ok: false, error: "taskId is required in webhook payload" });
      return true;
    }

    if (!shouldAcceptEventType(params.config, event.eventType)) {
      sendJson(res, 202, {
        ok: true,
        status: "ignored",
        reason: "event_type_not_accepted",
        eventType: event.eventType ?? null
      });
      return true;
    }

    const assigneeAgentId = resolveDispatchAgentId(params.config, event);
    if (!assigneeAgentId) {
      sendJson(res, 202, {
        ok: true,
        status: "ignored",
        reason: "task_unassigned_to_agent",
        taskId: event.taskId
      });
      return true;
    }

    const dedupeKey = event.eventId ?? `${event.taskId}:${assigneeAgentId}`;
    const dedupeTtlMs = params.config.inboundDedupeTtlSeconds * 1000;
    if (isDuplicateEvent(dedupeKey, dedupeTtlMs)) {
      sendJson(res, 200, {
        ok: true,
        status: "duplicate",
        taskId: event.taskId,
        dedupeKey
      });
      return true;
    }

    try {
      const dispatched = await dispatchToOpenClawAgent({
        config: params.config,
        event,
        assigneeAgentId,
        taskOsClient,
        logger: params.logger
      });

      const normalizedEventType = (event.eventType ?? "").trim().toLowerCase();
      const shouldSyncInProgress =
        normalizedEventType === "task.assigned" || normalizedEventType === "task.created";
      if (shouldSyncInProgress && params.config.syncAssignmentDispatchState && params.config.agentApiToken) {
        taskOsClient
          .updateAgentTask({
            taskId: event.taskId,
            state: "in_progress",
            notes: `Dispatched to OpenClaw agent "${assigneeAgentId}" from webhook.`
          })
          .catch((error) => {
            params.logger.warn(
              `taskos-bridge failed to sync in_progress for taskId=${event.taskId}: ${String(error)}`
            );
          });
      }

      sendJson(res, 202, {
        ok: true,
        status: "dispatched",
        taskId: event.taskId,
        assigneeAgentId,
        eventType: event.eventType ?? null,
        eventId: event.eventId ?? null,
        openclawStatus: dispatched.status
      });
      return true;
    } catch (error) {
      seenEventAt.delete(dedupeKey);
      await markDispatchFailed({
        config: params.config,
        taskOsClient,
        taskId: event.taskId,
        assigneeAgentId,
        reason: String(error),
        logger: params.logger
      });
      params.logger.warn(
        `taskos-bridge inbound assignment dispatch failed taskId=${event.taskId}: ${String(error)}`
      );
      sendJson(res, 502, { ok: false, error: String(error), taskId: event.taskId });
      return true;
    }
  };
}
