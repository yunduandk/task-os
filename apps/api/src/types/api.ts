import type { Actor } from './domain.js';
import type { Task, List, ChangeSet, Approval, Notification, Reminder, TimeBlock, AgentRun, Agent, WebhookSubscription } from './db.js';

// Common API response wrapper
export type ApiResponse<T> = T;

// Paginated response
export type PaginatedResponse<T> = {
  items: T[];
  next_cursor: string | null;
  has_more?: boolean;
};

// Auth responses
export type LoginResponse = {
  actor: {
    workspaceId: string;
    actorType: string;
    actorId: string;
    scopes: string[];
  };
};

export type MeResponse = {
  actor: Actor;
};

export type LogoutResponse = {
  ok: boolean;
};

export type HealthResponse = {
  ok: boolean;
};

// Task responses
export type TasksResponse = {
  tasks: Task[];
  next_cursor: string | null;
};

export type TaskResponse = {
  task: Task;
};

export type TaskWatchersResponse = {
  watchers: Array<{
    user: {
      id: string;
      email: string;
      displayName: string;
      feishuOpenId: string | null;
    };
    createdAt: string;
  }>;
};

export type TaskCommentsResponse = {
  comments: Array<{
    id: string;
    taskId: string;
    userId: string;
    content: string;
    createdAt: string;
    updatedAt: string;
    deletedAt: string | null;
  }>;
};

export type TaskDependenciesResponse = {
  blocked_by: Task[];
  blocks: Task[];
  is_blocked: boolean;
};

// List responses
export type ListsResponse = {
  lists: List[];
};

export type ListMembersResponse = {
  members: Array<{
    user: {
      id: string;
      email: string;
      displayName: string;
      feishuOpenId: string | null;
    };
    role: string;
    createdAt: string;
  }>;
};

// Changeset responses
export type ChangesetResponse = {
  changeset: ChangeSet;
};

export type ChangesetsResponse = {
  changesets: ChangeSet[];
};

// Approval responses
export type ApprovalsResponse = {
  approvals: Approval[];
};

export type ApprovalResponse = {
  approval: Approval;
};

// Notification responses
export type NotificationsResponse = {
  notifications: Notification[];
};

export type NotificationSettingsResponse = {
  settings: Record<string, unknown>;
};

// Reminder responses
export type RemindersResponse = {
  reminders: Reminder[];
};

export type RemindersTickResponse = {
  processed: number;
  created_notifications: number;
  suppressed?: number;
  push?: {
    attempted: number;
    sent: number;
    failed: number;
  };
};

// TimeBlock responses
export type TimeBlocksResponse = {
  time_blocks: TimeBlock[];
};

// Agent responses
export type AgentsResponse = {
  agents: Agent[];
};

export type AgentResponse = {
  agent: Agent;
};

export type AgentRunsResponse = {
  agent_runs: AgentRun[];
};

export type AgentRunResponse = {
  agent_run: AgentRun;
};

// Search response
export type SearchResponse = {
  tasks: Task[];
  lists: List[];
  approvals: Approval[];
  agent_runs: AgentRun[];
};

// Token responses
export type MintTokenResponse = {
  token: string;
  token_id: string;
  scopes: string[];
};

// Webhook responses
export type WebhookSubscriptionsResponse = {
  subscriptions: WebhookSubscription[];
};

export type WebhookDeliveriesResponse = {
  deliveries: Array<{
    id: string;
    subscriptionId: string;
    eventType: string;
    payload: Record<string, unknown>;
    status: string;
    attempts: number;
    createdAt: string;
    sentAt: string | null;
  }>;
};

// Audit event response
export type AuditEventsResponse = {
  audit_events: Array<{
    id: string;
    workspaceId: string;
    resourceType: string;
    resourceId: string;
    actorType: string;
    actorId: string | null;
    action: string;
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
    createdAt: string;
  }>;
};

// Import/Export responses
export type ImportProposeResponse = {
  changeset: ChangeSet;
  summary: {
    total: number;
    created: number;
    updated: number;
    skipped: number;
    errors: Array<{ row: number; error: string }>;
  };
};

// Sync responses
export type SyncFeedResponse = {
  events: Array<{
    id: number;
    event_type: string;
    aggregate_type: string;
    aggregate_id: string;
    payload: Record<string, unknown>;
    created_at: string;
  }>;
  next_cursor: number;
  has_more: boolean;
};

export type SyncPushResponse = {
  results: Array<{
    idempotency_key: string;
    changeset?: ChangeSet;
    applied?: boolean;
    error?: {
      code: string;
      message: string;
      status_code: number;
      details?: unknown;
    };
  }>;
};

// Error response
export type ApiErrorResponse = {
  error: {
    code: string;
    message: string;
    details?: unknown;
    request_id?: string;
  };
};

// Planning responses
export type PlanningTodayResponse = {
  plan: {
    date: string;
    tasks: Array<{
      task: Task;
      timeblock?: TimeBlock;
    }>;
  };
  changeset?: ChangeSet;
  agent_run?: AgentRun;
};

export type PlanningWeekResponse = {
  plan: Array<{
    date: string;
    tasks: Array<{
      task: Task;
      timeblock?: TimeBlock;
    }>;
  }>;
  changeset?: ChangeSet;
  agent_run?: AgentRun;
};
