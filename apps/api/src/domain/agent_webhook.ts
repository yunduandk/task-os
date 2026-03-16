/**
 * Agent Webhook Module
 * Handles notifying external AI agents when tasks are assigned or updated
 */

import { createHmac } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { createDb } from '../db/client.js';
import { agents } from '../db/schema.js';

export type AgentWebhookPayload = {
  event: 'task.assigned' | 'task.updated' | 'task.unassigned' | 'agent.ping';
  timestamp: string;
  workspaceId: string;
  data: Record<string, unknown>;
};

export type WebhookResult =
  | { success: true; statusCode: number }
  | { success: false; error: string; retryable: boolean };

const DEFAULT_RETRY_POLICY = { maxRetries: 3, backoffMs: 1000 };

export async function sendAgentWebhook(opts: {
  db: ReturnType<typeof createDb>['db'];
  agentId: string;
  payload: AgentWebhookPayload;
}): Promise<WebhookResult> {
  const { db, agentId, payload } = opts;

  // Get agent webhook config
  const [agent] = await db
    .select({ config: agents.config, status: agents.status })
    .from(agents)
    .where(eq(agents.id, agentId))
    .limit(1);

  if (!agent || agent.status !== 'active') {
    return { success: false, error: 'Agent not found or inactive', retryable: false };
  }

  const webhookConfig = (agent.config as any)?.webhook;
  if (!webhookConfig?.url) {
    // No webhook configured - agent probably uses polling
    return { success: true, statusCode: 204 };
  }

  const { url, secret, retryPolicy = DEFAULT_RETRY_POLICY } = webhookConfig;

  // Check if event is in subscribed events list
  const subscribedEvents = webhookConfig.events || ['*'];
  if (!subscribedEvents.includes('*') && !subscribedEvents.includes(payload.event)) {
    return { success: true, statusCode: 204 };
  }

  const body = JSON.stringify(payload);
  const signature = secret
    ? createHmac('sha256', secret).update(body).digest('hex')
    : undefined;

  // Attempt with retries
  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= retryPolicy.maxRetries; attempt++) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 30000); // 30s timeout

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(signature && { 'X-Webhook-Signature': `sha256=${signature}` }),
          'X-Webhook-Event': payload.event,
          'X-Webhook-Attempt': String(attempt + 1)
        },
        body,
        signal: controller.signal
      });

      clearTimeout(timeout);

      if (response.ok || response.status === 409) {
        // 2xx or 409 (conflict/duplicate) are considered success
        return { success: true, statusCode: response.status };
      }

      // Check if error is retryable
      const retryable = response.status >= 500 || response.status === 429;
      if (!retryable) {
        return {
          success: false,
          error: `HTTP ${response.status}: ${await response.text()}`,
          retryable: false
        };
      }

      lastError = new Error(`HTTP ${response.status}`);
    } catch (e) {
      lastError = e instanceof Error ? e : new Error(String(e));
    }

    // Exponential backoff before retry
    if (attempt < retryPolicy.maxRetries) {
      const delay = retryPolicy.backoffMs * Math.pow(2, attempt);
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  return {
    success: false,
    error: lastError?.message ?? 'Webhook failed after max retries',
    retryable: false
  };
}

/**
 * Trigger webhook when task is assigned to agent
 */
export async function notifyTaskAssigned(opts: {
  db: ReturnType<typeof createDb>['db'];
  agentId: string;
  taskId: string;
  task: {
    title: string;
    description?: string | null;
    priority: number;
    dueAt?: string | null;
    status: string;
  };
  assignmentType: string;
  humanUserId?: string | null;
}): Promise<void> {
  const { db, agentId, taskId, task, assignmentType, humanUserId } = opts;

  // Fire and forget - don't block the request
  sendAgentWebhook({
    db,
    agentId,
    payload: {
      event: 'task.assigned',
      timestamp: new Date().toISOString(),
      workspaceId: '', // Will be filled by caller
      data: {
        taskId,
        task,
        assignment: {
          type: assignmentType,
          humanCollaborator: humanUserId,
          assignedAt: new Date().toISOString()
        }
      }
    }
  }).catch(() => {
    // Webhook failures are logged but don't fail the assignment
  });
}

/**
 * Trigger webhook when task assigned to agent is updated
 */
export async function notifyTaskUpdated(opts: {
  db: ReturnType<typeof createDb>['db'];
  agentId: string;
  taskId: string;
  changes: Record<string, unknown>;
}): Promise<void> {
  const { db, agentId, taskId, changes } = opts;

  sendAgentWebhook({
    db,
    agentId,
    payload: {
      event: 'task.updated',
      timestamp: new Date().toISOString(),
      workspaceId: '',
      data: { taskId, changes }
    }
  }).catch(() => {});
}

/**
 * Trigger webhook when task is unassigned from agent
 */
export async function notifyTaskUnassigned(opts: {
  db: ReturnType<typeof createDb>['db'];
  agentId: string;
  taskId: string;
  reason?: string;
  nextAssigneeAgentId?: string | null;
}): Promise<void> {
  const { db, agentId, taskId, reason, nextAssigneeAgentId } = opts;

  sendAgentWebhook({
    db,
    agentId,
    payload: {
      event: 'task.unassigned',
      timestamp: new Date().toISOString(),
      workspaceId: '',
      data: {
        taskId,
        reason: reason ?? 'unassigned',
        nextAssigneeAgentId: nextAssigneeAgentId ?? null
      }
    }
  }).catch(() => {});
}
