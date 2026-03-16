import { createHmac } from 'node:crypto';

export type TaskOsBridgeEvent = {
  eventType: 'task.assigned' | 'task.unassigned' | 'task.created';
  eventId: string;
  timestamp: string;
  workspaceId: string;
  data: {
    taskId: string;
    task_id: string;
    task?: {
      id: string;
      title?: string;
      description?: string;
      status?: string;
      priority?: number;
      dueAt?: string | null;
      tags?: string[];
    };
    assigneeAgentId?: string;
    assignee_agent_id?: string;
    assignmentType?: string;
    assignment_type?: string;
  };
};

export type TaskOsBridgeSenderConfig = {
  url: string;
  token: string;
  signingSecret?: string;
  includeTaskCreated: boolean;
  retryPolicy: {
    maxRetries: number;
    backoffMs: number;
    timeoutMs: number;
  };
};

export type TaskOsBridgeSendResult = {
  success: boolean;
  retryable: boolean;
  statusCode?: number;
  attempts: number;
  error?: string;
};

function readEnvString(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readEnvNumber(value: string | undefined, fallback: number, min: number, max: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

function readEnvBoolean(value: string | undefined, fallback: boolean): boolean {
  if (!value) return fallback;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeSignature(secret: string, timestamp: string, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

function backoffDelayMs(baseMs: number, attemptIndex: number): number {
  const exp = Math.max(0, Math.min(10, attemptIndex));
  return Math.min(60_000, baseMs * Math.pow(2, exp));
}

export function resolveTaskOsBridgeSenderConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): TaskOsBridgeSenderConfig | null {
  const url = readEnvString(env.TASK_OS_AGENT_BRIDGE_URL);
  const token = readEnvString(env.TASK_OS_AGENT_BRIDGE_TOKEN);
  if (!url || !token) return null;

  const signingSecret = readEnvString(env.TASK_OS_AGENT_BRIDGE_SIGNING_SECRET);
  const includeTaskCreated = readEnvBoolean(env.TASK_OS_AGENT_BRIDGE_INCLUDE_TASK_CREATED, false);
  const retryPolicy = {
    maxRetries: readEnvNumber(env.TASK_OS_AGENT_BRIDGE_MAX_RETRIES, 3, 0, 10),
    backoffMs: readEnvNumber(env.TASK_OS_AGENT_BRIDGE_BACKOFF_MS, 1000, 100, 60_000),
    timeoutMs: readEnvNumber(env.TASK_OS_AGENT_BRIDGE_TIMEOUT_MS, 10_000, 1000, 60_000)
  };

  return { url, token, signingSecret, includeTaskCreated, retryPolicy };
}

export async function sendTaskOsBridgeEvent(opts: {
  config: TaskOsBridgeSenderConfig;
  event: TaskOsBridgeEvent;
}): Promise<TaskOsBridgeSendResult> {
  const { config, event } = opts;
  const body = JSON.stringify({
    eventType: event.eventType,
    eventId: event.eventId,
    timestamp: event.timestamp,
    workspaceId: event.workspaceId,
    data: event.data
  });
  const signedAt = new Date().toISOString();
  const signature = config.signingSecret
    ? computeSignature(config.signingSecret, signedAt, body)
    : undefined;

  let lastError = 'unknown error';

  for (let attempt = 0; attempt <= config.retryPolicy.maxRetries; attempt += 1) {
    const attemptCount = attempt + 1;
    try {
      const response = await fetch(config.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.token}`,
          'Content-Type': 'application/json',
          'X-TaskOS-Event': event.eventType,
          'X-TaskOS-Event-Id': event.eventId,
          'X-TaskOS-Timestamp': signedAt,
          'X-TaskOS-Attempt': String(attemptCount),
          ...(signature ? { 'X-TaskOS-Signature': `sha256=${signature}` } : {})
        },
        body,
        signal: AbortSignal.timeout(config.retryPolicy.timeoutMs)
      });

      if (response.ok || response.status === 409) {
        return {
          success: true,
          retryable: false,
          statusCode: response.status,
          attempts: attemptCount
        };
      }

      const message = await response.text().catch(() => '');
      lastError = `HTTP ${response.status}${message ? `: ${message.slice(0, 500)}` : ''}`;
      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable) {
        return {
          success: false,
          retryable: false,
          statusCode: response.status,
          attempts: attemptCount,
          error: lastError
        };
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }

    if (attempt < config.retryPolicy.maxRetries) {
      await sleep(backoffDelayMs(config.retryPolicy.backoffMs, attempt));
    }
  }

  return {
    success: false,
    retryable: true,
    attempts: config.retryPolicy.maxRetries + 1,
    error: lastError
  };
}
