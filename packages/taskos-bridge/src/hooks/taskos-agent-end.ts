import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  PluginHookAgentContext,
  PluginHookAgentEndEvent,
  PluginLogger
} from "openclaw/plugin-sdk";
import type { ResolvedTaskOsBridgeConfig } from "../types.js";
import { TaskOsClient } from "../taskos-client.js";

type SessionStoreEntry = {
  sessionId?: string;
};

type SessionLogRecord = {
  type?: string;
  message?: {
    role?: string;
    toolName?: string;
    content?: Array<{ type?: string; text?: string }>;
    details?: Record<string, unknown>;
  };
};

const MESSAGE_TASK_RE =
  /(发(?:个)?信息|发消息|发送(?:一条)?消息|提醒|通知|告诉(?!我)|私信|direct message|send(?:\s+a)?\s+message)/i;

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

function extractTaskIdFromSessionKey(sessionKey: string | undefined, prefix: string): string | null {
  if (!sessionKey) {
    return null;
  }

  if (sessionKey.startsWith(prefix)) {
    const parts = sessionKey.split(":");
    const taskId = parts[parts.length - 1];
    return taskId && taskId.length > 0 ? taskId : null;
  }

  const normalizedPrefix = prefix.replace(/^:+/, "").replace(/:+$/, "");
  const marker = `:${normalizedPrefix}:assignment:`;
  const index = sessionKey.indexOf(marker);
  if (index < 0) {
    return null;
  }
  const taskId = sessionKey.slice(index + marker.length).trim();
  return taskId.length > 0 ? taskId : null;
}

function extractAgentIdFromSessionKey(sessionKey: string | undefined): string {
  if (!sessionKey) {
    return "main";
  }
  const parts = sessionKey.split(":");
  return parts[0] === "agent" && parts[1] ? parts[1] : "main";
}

function extractTextFromContent(content: Array<{ type?: string; text?: string }> | undefined): string {
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((entry) => (entry?.type === "text" ? readString(entry.text) : undefined))
    .filter((entry): entry is string => Boolean(entry))
    .join("\n");
}

function extractToolError(record: SessionLogRecord): string | undefined {
  const details = asRecord(record.message?.details);
  const directError = readString(details?.error);
  if (directError) {
    return directError;
  }
  const contentText = extractTextFromContent(record.message?.content);
  if (!contentText) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(contentText) as unknown;
    const parsedRecord = asRecord(parsed);
    const parsedError = readString(parsedRecord?.error);
    if (parsedError) {
      return parsedError;
    }
  } catch {
    // ignore non-JSON tool payloads
  }
  return undefined;
}

async function loadSessionLogRecords(sessionKey: string | undefined): Promise<SessionLogRecord[]> {
  if (!sessionKey) {
    return [];
  }
  const agentId = extractAgentIdFromSessionKey(sessionKey);
  const sessionsDir = path.join(os.homedir(), ".openclaw", "agents", agentId, "sessions");
  const sessionIndexPath = path.join(sessionsDir, "sessions.json");
  let sessionIndex: Record<string, SessionStoreEntry>;
  try {
    const parsed = JSON.parse(await fs.readFile(sessionIndexPath, "utf8")) as unknown;
    const root = asRecord(parsed) ?? {};
    const wrappedSessions = asRecord(root.sessions);
    sessionIndex = (wrappedSessions ?? root) as Record<string, SessionStoreEntry>;
  } catch (error) {
    if (isMissingFileError(error)) {
      return [];
    }
    throw error;
  }
  const sessionId = readString(sessionIndex[sessionKey]?.sessionId);
  if (!sessionId) {
    return [];
  }
  const transcriptPath = path.join(sessionsDir, `${sessionId}.jsonl`);
  let transcript: string;
  try {
    transcript = await fs.readFile(transcriptPath, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      return [];
    }
    throw error;
  }
  return transcript
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SessionLogRecord);
}

async function validateTaskCompletionFromTranscript(sessionKey: string | undefined): Promise<string | null> {
  let records: SessionLogRecord[] = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    records = await loadSessionLogRecords(sessionKey);
    if (records.length > 0) {
      break;
    }
    if (attempt < 3) {
      await delay(1200);
    }
  }
  if (records.length === 0) {
    return "TRANSIENT: Session transcript unavailable for verification.";
  }
  const firstUserText =
    records
      .map((record) =>
        record.message?.role === "user" ? extractTextFromContent(record.message?.content) : ""
      )
      .find((text) => text.length > 0) ?? "";
  if (!firstUserText) {
    return "TRANSIENT: Session transcript missing user prompt; cannot verify task completion.";
  }
  if (!MESSAGE_TASK_RE.test(firstUserText)) {
    return null;
  }

  let sendSucceeded = false;
  let lastRelevantError: string | undefined;

  for (const record of records) {
    if (record.type !== "message" || record.message?.role !== "toolResult") {
      continue;
    }
    const toolName = readString(record.message.toolName);
    const toolError = extractToolError(record);
    if (toolName === "feishu_search_user" && toolError) {
      lastRelevantError = `Feishu user lookup failed: ${toolError}`;
    }
    if (toolName === "feishu_im_user_message") {
      if (toolError) {
        lastRelevantError = `Feishu direct message failed: ${toolError}`;
      } else {
        sendSucceeded = true;
      }
    }
    if (toolName === "message") {
      if (toolError) {
        lastRelevantError = `Message tool failed: ${toolError}`;
        continue;
      }
      const details = asRecord(record.message.details);
      const channel = readString(details?.channel)?.toLowerCase();
      if (channel === "feishu") {
        sendSucceeded = true;
      }
    }
  }

  if (sendSucceeded) {
    return null;
  }

  return lastRelevantError ?? "Message task did not record any successful Feishu direct-message tool call.";
}

export async function handleTaskOsAgentEnd(params: {
  config: ResolvedTaskOsBridgeConfig;
  logger: PluginLogger;
  event: PluginHookAgentEndEvent;
  context: PluginHookAgentContext;
}): Promise<void> {
  if (!params.config.syncAgentOutcome) {
    return;
  }

  const taskId = extractTaskIdFromSessionKey(params.context.sessionKey, params.config.sessionPrefix);
  if (!taskId) {
    return;
  }

  let state: "completed" | "failed" = params.event.success ? "completed" : "failed";
  let notes = params.event.success
    ? "OpenClaw agent run finished successfully."
    : `OpenClaw agent run failed: ${params.event.error ?? "unknown error"}`;

  if (params.event.success) {
    try {
      const validationFailure = await validateTaskCompletionFromTranscript(params.context.sessionKey);
      if (validationFailure) {
        const transient = validationFailure.startsWith("TRANSIENT:");
        if (transient) {
          const reason = validationFailure.replace(/^TRANSIENT:\s*/i, "").trim();
          notes = `OpenClaw agent run completed; transcript verification pending: ${reason}`;
          params.logger.warn(
            `taskos-bridge completion verification deferred taskId=${taskId}: ${reason}`
          );
        } else {
          state = "failed";
          notes = `OpenClaw agent run could not be verified: ${validationFailure}`;
        }
      }
    } catch (error) {
      state = "failed";
      notes = `OpenClaw agent run could not be verified: ${String(error)}`;
      params.logger.warn(
        `taskos-bridge completion validation failed taskId=${taskId}: ${String(error)}`
      );
    }
  }

  try {
    const client = new TaskOsClient(params.config);
    await client.updateAgentTask({ taskId, state, notes });
    params.logger.info(`taskos-bridge synced agent_end taskId=${taskId} state=${state}`);
  } catch (error) {
    params.logger.warn(`taskos-bridge failed to sync agent_end for taskId=${taskId}: ${String(error)}`);
  }
}
