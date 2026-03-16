import type { Db } from './db.js';

// Actor type (authenticated user/agent)
export type ActorType = 'human' | 'agent' | 'integration' | 'system';

export type Actor = {
  workspaceId: string;
  actorType: ActorType;
  actorId: string;
  scopes: string[];
  role?: 'owner' | 'admin' | 'member' | 'guest';
};

// Common context for domain operations
export type DomainContext = {
  db: Db;
  workspaceId: string;
  actor: Actor;
};

// Task status
export type TaskStatus = 'todo' | 'doing' | 'done' | 'canceled' | 'draft';

// List status
export type ListStatus = 'active' | 'completed' | 'archived' | 'deferred' | 'suspended';

// Approval decision
export type ApprovalDecision = 'pending' | 'approved' | 'rejected';

// ChangeSet status
export type ChangeSetStatus = 'proposed' | 'requires_approval' | 'approved' | 'rejected' | 'applied' | 'expired';

// Policy decision
export type PolicyDecision = 'ALLOW' | 'REQUIRE_APPROVAL' | 'DENY';

// Agent run status
export type AgentRunStatus = 'running' | 'succeeded' | 'failed' | 'rolled_back';

// Notification status
export type NotificationStatus = 'pending' | 'acked';

// Reminder status
export type ReminderStatus = 'scheduled' | 'sent' | 'acked' | 'canceled' | 'dead';

// Push delivery status
export type PushDeliveryStatus = 'pending' | 'sent' | 'failed';

// Webhook delivery status
export type WebhookDeliveryStatus = 'pending' | 'sent' | 'failed';

// Email delivery status
export type EmailDeliveryStatus = 'pending' | 'sent' | 'failed';

// Focus session status
export type FocusSessionStatus = 'running' | 'finished' | 'canceled';

// Workflow run status
export type WorkflowRunStatus = 'running' | 'succeeded' | 'failed' | 'canceled';

// Outbox event types
export type OutboxEventType =
  | 'task.created'
  | 'task.updated'
  | 'task.deleted'
  | 'task.restored'
  | 'task.link.added'
  | 'task.link.removed'
  | 'task.instance.updated'
  | 'list.created'
  | 'list.updated'
  | 'list.deleted'
  | 'changeset.proposed'
  | 'changeset.applied'
  | 'changeset.rejected'
  | 'approval.created'
  | 'approval.approved'
  | 'approval.rejected'
  | 'timeblock.created'
  | 'timeblock.updated'
  | 'timeblock.moved'
  | 'timeblock.deleted'
  | 'reminder.created'
  | 'reminder.updated'
  | 'reminder.canceled'
  | 'reminder.retried'
  | 'reminder.dead_letter'
  | 'notification.created'
  | 'notification.acked'
  | 'notification_settings.updated'
  | 'agent_run.started'
  | 'agent_run.succeeded'
  | 'agent_run.rollback_proposed';
