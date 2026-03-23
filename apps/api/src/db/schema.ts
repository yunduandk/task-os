import {
  AnyPgColumn,
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid
} from 'drizzle-orm/pg-core';

export const actorTypeEnum = pgEnum('actor_type', [
  'human',
  'agent',
  'integration',
  'system'
]);

export const changesetStatusEnum = pgEnum('changeset_status', [
  'proposed',
  'requires_approval',
  'approved',
  'rejected',
  'applied',
  'expired'
]);

export const approvalDecisionEnum = pgEnum('approval_decision', [
  'pending',
  'approved',
  'rejected'
]);

export const policyDecisionEnum = pgEnum('policy_decision', [
  'ALLOW',
  'REQUIRE_APPROVAL',
  'DENY'
]);

export const taskStatusEnum = pgEnum('task_status', [
  'todo',
  'doing',
  'done',
  'canceled',
  'draft'
]);

export const listStatusEnum = pgEnum('list_status', [
  'active',      // 已创建/活跃
  'completed',   // 已完成
  'archived',    // 已归档
  'deferred',    // 已延期
  'suspended'    // 挂起
]);

export const agentRunStatusEnum = pgEnum('agent_run_status', [
  'running',
  'succeeded',
  'failed',
  'rolled_back'
]);

// Workspace roles: boss (最高权限), employee (员工)
export const workspaceRoleEnum = pgEnum('workspace_role', [
  'boss',     // BOSS: 创建区块, 邀请成员, 管理所有清单
  'employee'  // 员工: 仅查看/修改指派给自己或自己创建的清单
]);

// Workspace invitation status
export const invitationStatusEnum = pgEnum('invitation_status', [
  'pending',
  'accepted',
  'declined',
  'expired'
]);

export const workspaces = pgTable(
  'workspaces',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    isPersonal: boolean('is_personal').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    nameIdx: uniqueIndex('workspaces_name_uq').on(t.name)
  })
);

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    displayName: text('display_name').notNull(),
    feishuOpenId: text('feishu_open_id'),
    passwordHash: text('password_hash'), // Nullable for backward compatibility with email-code auth
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    emailIdx: uniqueIndex('users_email_uq').on(t.email),
    feishuOpenIdIdx: uniqueIndex('users_feishu_open_id_uq').on(t.feishuOpenId)
  })
);

// Email verification codes for passwordless authentication
export const emailVerificationCodes = pgTable(
  'email_verification_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    code: text('code').notNull(), // bcrypt hashed verification code
    purpose: text('purpose').notNull().default('login'), // login | register | reset
    attempts: integer('attempts').notNull().default(0),
    isUsed: boolean('is_used').notNull().default(false),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    usedAt: timestamp('used_at', { withTimezone: true })
  },
  (t) => ({
    byEmail: index('email_verification_codes_email_idx').on(t.email, t.createdAt)
  })
);

export const workspaceMembers = pgTable(
  'workspace_members',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    displayName: text('display_name'),
    role: workspaceRoleEnum('role').notNull().default('employee'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    pk: primaryKey({ columns: [t.workspaceId, t.userId], name: 'workspace_members_pk' }),
    byWorkspace: index('workspace_members_workspace_idx').on(t.workspaceId),
    byUser: index('workspace_members_user_idx').on(t.userId)
  })
);

// Workspace invitations
export const workspaceInvitations = pgTable(
  'workspace_invitations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    inviterUserId: uuid('inviter_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    inviteeEmail: text('invitee_email').notNull(),
    inviteeDisplayName: text('invitee_display_name'),
    inviteeFeishuOpenId: text('invitee_feishu_open_id'),
    role: workspaceRoleEnum('role').notNull().default('employee'),
    status: invitationStatusEnum('status').notNull().default('pending'),
    token: text('token').notNull(), // Unique token for invitation link
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    respondedAt: timestamp('responded_at', { withTimezone: true })
  },
  (t) => ({
    byWorkspace: index('workspace_invitations_workspace_idx').on(t.workspaceId),
    byInviteeEmail: index('workspace_invitations_email_idx').on(t.inviteeEmail),
    byToken: uniqueIndex('workspace_invitations_token_uq').on(t.token)
  })
);

export const agentPrincipals = pgTable(
  'agent_principals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('agent_principals_workspace_idx').on(t.workspaceId),
    workspaceNameUq: uniqueIndex('agent_principals_workspace_name_uq').on(
      t.workspaceId,
      t.name
    )
  })
);

// Unified auth token table: covers human/agent/integration/system.
export const authTokens = pgTable(
  'auth_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    actorType: actorTypeEnum('actor_type').notNull(),
    actorId: uuid('actor_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    scopes: jsonb('scopes').$type<string[]>().notNull().default([]),
    isRevoked: boolean('is_revoked').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true })
  },
  (t) => ({
    tokenHashUq: uniqueIndex('auth_tokens_token_hash_uq').on(t.tokenHash),
    byActor: index('auth_tokens_actor_idx').on(t.workspaceId, t.actorType, t.actorId)
  })
);

export const lists = pgTable(
  'lists',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    // P3: list-level sharing. 'workspace' = visible to all workspace members, 'restricted' = explicit list_members only.
    access: text('access').notNull().default('workspace'),
    sortOrder: integer('sort_order').notNull().default(0),
    status: listStatusEnum('status').notNull().default('active'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    suspendedAt: timestamp('suspended_at', { withTimezone: true }),
    deferredUntil: timestamp('deferred_until', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('lists_workspace_idx').on(t.workspaceId),
    workspaceNameUq: uniqueIndex('lists_workspace_name_uq').on(t.workspaceId, t.name),
    workspaceIdIdUq: uniqueIndex('lists_workspace_id_id_uq').on(t.workspaceId, t.id)
  })
);

export const listMembers = pgTable(
  'list_members',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    listId: uuid('list_id')
      .notNull()
      .references(() => lists.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('viewer'), // 'viewer' | 'editor'
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    pk: primaryKey({ columns: [t.workspaceId, t.listId, t.userId], name: 'list_members_pk' }),
    byList: index('list_members_list_idx').on(t.workspaceId, t.listId),
    byUser: index('list_members_user_idx').on(t.workspaceId, t.userId)
  })
);

export const tasks = pgTable(
  'tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    listId: uuid('list_id'),
    assigneeUserId: uuid('assignee_user_id').references(() => users.id, { onDelete: 'set null' }),
    assigneeAgentId: uuid('assignee_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    notifyUserId: uuid('notify_user_id').references(() => users.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    briefTitle: text('brief_title'),
    description: text('description').notNull().default(''),
    status: taskStatusEnum('status').notNull().default('todo'),
    priority: integer('priority').notNull().default(0),
    tags: jsonb('tags').$type<string[]>().notNull().default([]),
    sourceType: text('source_type').notNull().default('human'),
    sourceRef: text('source_ref'),
    rrule: text('rrule'),
    rruleTzid: text('rrule_tzid'),
    startAt: timestamp('start_at', { withTimezone: true }),
    dueAt: timestamp('due_at', { withTimezone: true }),
    estimatedMinutes: integer('estimated_minutes'),
    parentTaskId: uuid('parent_task_id'),
    version: integer('version').notNull().default(0),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('tasks_workspace_idx').on(t.workspaceId),
    byList: index('tasks_list_idx').on(t.workspaceId, t.listId),
    byDue: index('tasks_due_idx').on(t.workspaceId, t.dueAt),
    byAssignee: index('tasks_assignee_idx').on(t.workspaceId, t.assigneeUserId),
    byCreator: index('tasks_creator_idx').on(t.workspaceId, t.createdBy),
    byNotify: index('tasks_notify_idx').on(t.workspaceId, t.notifyUserId),
    byDeleted: index('tasks_deleted_idx').on(t.workspaceId, t.deletedAt),
    workspaceIdIdUq: uniqueIndex('tasks_workspace_id_id_uq').on(t.workspaceId, t.id),
    listFk: foreignKey({
      columns: [t.workspaceId, t.listId],
      foreignColumns: [lists.workspaceId, lists.id],
      name: 'tasks_workspace_list_fk'
    }),
    parentTaskFk: foreignKey({
      columns: [t.workspaceId, t.parentTaskId],
      foreignColumns: [t.workspaceId, t.id] as unknown as [AnyPgColumn, AnyPgColumn],
      name: 'tasks_workspace_parent_task_fk'
    })
  })
);

export const taskInstanceOverrides = pgTable(
  'task_instance_overrides',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').notNull(),
    occurrenceAt: timestamp('occurrence_at', { withTimezone: true }).notNull(),
    status: text('status').notNull().default('todo'),
    titleOverride: text('title_override'),
    descriptionOverride: text('description_override'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('task_instance_overrides_workspace_idx').on(t.workspaceId),
    byTask: index('task_instance_overrides_task_idx').on(t.workspaceId, t.taskId),
    uq: uniqueIndex('task_instance_overrides_uq').on(t.workspaceId, t.taskId, t.occurrenceAt),
    taskFk: foreignKey({
      columns: [t.workspaceId, t.taskId],
      foreignColumns: [tasks.workspaceId, tasks.id],
      name: 'task_instance_overrides_workspace_task_fk'
    })
  })
);

export const taskLinks = pgTable(
  'task_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    title: text('title'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspaceTask: index('task_links_workspace_task_idx').on(t.workspaceId, t.taskId),
    uq: uniqueIndex('task_links_workspace_task_url_uq').on(t.workspaceId, t.taskId, t.url)
  })
);

export const taskAttachments = pgTable(
  'task_attachments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    title: text('title'),
    contentType: text('content_type'),
    bytes: integer('bytes'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspaceTask: index('task_attachments_workspace_task_idx').on(t.workspaceId, t.taskId),
    uq: uniqueIndex('task_attachments_workspace_task_url_uq').on(t.workspaceId, t.taskId, t.url)
  })
);

export const timeBlocks = pgTable(
  'time_blocks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    title: text('title').notNull().default(''),
    startAt: timestamp('start_at', { withTimezone: true }).notNull(),
    endAt: timestamp('end_at', { withTimezone: true }).notNull(),
    version: integer('version').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('time_blocks_workspace_idx').on(t.workspaceId),
    byRange: index('time_blocks_range_idx').on(t.workspaceId, t.startAt, t.endAt)
  })
);

// Planning preferences for agent scheduling
export const planningPreferences = pgTable(
  'planning_preferences',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }), // NULL = workspace default
    name: text('name').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    workStart: text('work_start').notNull().default('09:00'), // HH:MM
    workEnd: text('work_end').notNull().default('17:00'), // HH:MM
    workDays: jsonb('work_days').$type<string[]>().notNull().default(['MO', 'TU', 'WE', 'TH', 'FR']),
    defaultTaskMinutes: integer('default_task_minutes').notNull().default(30),
    maxTasksPerDay: integer('max_tasks_per_day').notNull().default(20),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('planning_preferences_workspace_idx').on(t.workspaceId),
    byUser: index('planning_preferences_user_idx').on(t.workspaceId, t.userId),
    byDefault: index('planning_preferences_default_idx').on(t.workspaceId, t.isDefault)
  })
);

// Recurring unavailable times for agent scheduling
export const unavailableTimes = pgTable(
  'unavailable_times',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    rrule: text('rrule'), // e.g., FREQ=WEEKLY;BYDAY=MO,WE
    rruleTzid: text('rrule_tzid'),
    startTime: text('start_time').notNull(), // HH:MM
    endTime: text('end_time').notNull(), // HH:MM
    validFrom: text('valid_from'), // YYYY-MM-DD
    validUntil: text('valid_until'), // YYYY-MM-DD
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('unavailable_times_workspace_idx').on(t.workspaceId)
  })
);

// Optional personal modules (P1/P2): focus sessions (pomodoro-like).
export const focusSessions = pgTable(
  'focus_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    kind: text('kind').notNull().default('pomodoro'), // pomodoro|break|custom
    title: text('title').notNull().default(''),
    plannedSeconds: integer('planned_seconds').notNull().default(1500),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    status: text('status').notNull().default('running'), // running|finished|canceled
    version: integer('version').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('focus_sessions_workspace_idx').on(t.workspaceId, t.createdAt),
    byStatus: index('focus_sessions_status_idx').on(t.workspaceId, t.status, t.createdAt),
    byUser: index('focus_sessions_user_idx').on(t.workspaceId, t.userId, t.createdAt)
  })
);

// Optional personal modules (P1/P2): habits + daily entries.
export const habits = pgTable(
  'habits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    notes: text('notes').notNull().default(''),
    rrule: text('rrule'),
    rruleTzid: text('rrule_tzid'),
    targetPerDay: integer('target_per_day').notNull().default(1),
    unit: text('unit').notNull().default('次'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    version: integer('version').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('habits_workspace_idx').on(t.workspaceId, t.createdAt),
    byArchived: index('habits_archived_idx').on(t.workspaceId, t.archivedAt)
  })
);

export const habitEntries = pgTable(
  'habit_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    habitId: uuid('habit_id')
      .notNull()
      .references(() => habits.id, { onDelete: 'cascade' }),
    day: text('day').notNull(), // YYYY-MM-DD, interpreted in the habit's tzid.
    count: integer('count').notNull().default(0),
    status: text('status').notNull().default('active'), // active|skipped
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byHabit: index('habit_entries_habit_idx').on(t.workspaceId, t.habitId, t.day),
    uq: uniqueIndex('habit_entries_uq').on(t.workspaceId, t.habitId, t.day)
  })
);

// Optional personal modules (P1/P2): anniversaries / countdown days.
export const anniversaries = pgTable(
  'anniversaries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    date: text('date').notNull(), // YYYY-MM-DD
    tzid: text('tzid'),
    isYearly: boolean('is_yearly').notNull().default(true),
    notes: text('notes').notNull().default(''),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    version: integer('version').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('anniversaries_workspace_idx').on(t.workspaceId, t.createdAt),
    byDate: index('anniversaries_date_idx').on(t.workspaceId, t.date),
    byDeleted: index('anniversaries_deleted_idx').on(t.workspaceId, t.deletedAt)
  })
);

// AI Agents registry: manage AI identities as assignable actors
export const agents = pgTable(
  'agents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    // Agent capabilities and configuration
    capabilities: jsonb('capabilities').$type<string[]>().notNull().default([]),
    config: jsonb('config').$type<{
      model?: string;
      temperature?: number;
      systemPrompt?: string;
      // Webhook configuration for external communication
      webhook?: {
        url: string;
        secret?: string;
        events?: string[];
        retryPolicy?: { maxRetries: number; backoffMs: number };
      };
      // Polling configuration for agents that poll instead of webhook
      polling?: {
        enabled: boolean;
        intervalSec?: number;
      };
    }>().notNull().default({}),
    // Status: active, paused, archived
    status: text('status').notNull().default('active'),
    // Created by
    createdBy: uuid('created_by').references(() => users.id),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    version: integer('version').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('agents_workspace_idx').on(t.workspaceId, t.createdAt),
    byStatus: index('agents_status_idx').on(t.workspaceId, t.status)
  })
);

// Agent-Task assignments: track tasks assigned to agents with collaboration state
export const agentTaskAssignments = pgTable(
  'agent_task_assignments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    // Assignment type: solo (AI only), collaborative (human + AI), review (AI done, needs human review)
    assignmentType: text('assignment_type').notNull().default('solo'),
    // Collaboration state
    state: text('state').notNull().default('pending'), // pending|in_progress|waiting_human|completed|failed
    // Human collaborator for collaborative tasks
    humanUserId: uuid('human_user_id').references(() => users.id),
    // AI reasoning/progress notes
    agentNotes: text('agent_notes').notNull().default(''),
    // Human feedback for collaboration
    humanFeedback: text('human_feedback').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byAgent: index('agent_task_agent_idx').on(t.workspaceId, t.agentId, t.state),
    byTask: index('agent_task_task_idx').on(t.workspaceId, t.taskId),
    byHuman: index('agent_task_human_idx').on(t.workspaceId, t.humanUserId, t.state),
    uq: uniqueIndex('agent_task_uq').on(t.workspaceId, t.agentId, t.taskId)
  })
);

export const agentRuns = pgTable(
  'agent_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    actorType: actorTypeEnum('actor_type').notNull(),
    actorId: uuid('actor_id').notNull(),
    status: agentRunStatusEnum('status').notNull().default('running'),
    inputSummary: text('input_summary').notNull().default(''),
    plan: jsonb('plan').$type<unknown>().notNull().default({}),
    toolCalls: jsonb('tool_calls').$type<unknown[]>().notNull().default([]),
    artifacts: jsonb('artifacts').$type<unknown[]>().notNull().default([]),
    error: jsonb('error').$type<unknown>().default(null),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true })
  },
  (t) => ({
    byWorkspace: index('agent_runs_workspace_idx').on(t.workspaceId),
    byStatus: index('agent_runs_status_idx').on(t.workspaceId, t.status)
  })
);

export const taskWatchers = pgTable(
  'task_watchers',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    pk: primaryKey({ columns: [t.workspaceId, t.taskId, t.userId], name: 'task_watchers_pk' }),
    byTask: index('task_watchers_task_idx').on(t.workspaceId, t.taskId),
    byUser: index('task_watchers_user_idx').on(t.workspaceId, t.userId)
  })
);

export const taskComments = pgTable(
  'task_comments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    authorActorType: actorTypeEnum('author_actor_type').notNull(),
    authorActorId: uuid('author_actor_id').notNull(),
    body: text('body').notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byTask: index('task_comments_task_idx').on(t.workspaceId, t.taskId, t.createdAt)
  })
);

// Comment mentions - tracks which users were @mentioned in comments
export const commentMentions = pgTable(
  'comment_mentions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    commentId: uuid('comment_id')
      .notNull()
      .references(() => taskComments.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    mentionedUserId: uuid('mentioned_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byComment: index('comment_mentions_comment_idx').on(t.commentId),
    byUser: index('comment_mentions_user_idx').on(t.mentionedUserId, t.createdAt),
    uq: uniqueIndex('comment_mentions_uq').on(t.commentId, t.mentionedUserId)
  })
);

export const taskDependencies = pgTable(
  'task_dependencies',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    blockerTaskId: uuid('blocker_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    blockedTaskId: uuid('blocked_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    pk: primaryKey({
      columns: [t.workspaceId, t.blockerTaskId, t.blockedTaskId],
      name: 'task_dependencies_pk'
    }),
    byBlocked: index('task_dependencies_blocked_idx').on(t.workspaceId, t.blockedTaskId),
    byBlocker: index('task_dependencies_blocker_idx').on(t.workspaceId, t.blockerTaskId)
  })
);

export type Operation =
  | {
      type: 'list.create';
      list: { id?: string; name: string; sortOrder?: number };
    }
  | {
      type: 'list.reorder';
      listId: string;
      sortOrder: number;
      expectedVersion?: number; // reserved for future
    }
  | {
      type: 'list.update';
      listId: string;
      expectedVersion?: number;
      patch: {
        name?: string;
        status?: 'active' | 'completed' | 'archived' | 'deferred' | 'suspended';
        deferredUntil?: string | null;
      };
    }
  | {
      type: 'list.access.set';
      listId: string;
      access: 'workspace' | 'restricted';
    }
  | {
      type: 'list.delete';
      listId: string;
      expectedVersion?: number;
    }
  | {
      type: 'list.member.add';
      listId: string;
      userId: string;
      role: 'viewer' | 'editor';
    }
  | {
      type: 'list.member.update_role';
      listId: string;
      userId: string;
      role: 'viewer' | 'editor';
    }
  | {
      type: 'list.member.remove';
      listId: string;
      userId: string;
    }
  | {
      type: 'workspace.member.add';
      member: {
        email: string;
        displayName?: string;
        feishuOpenId: string;
        role: 'boss' | 'employee';
      };
    }
  | {
      type: 'workspace.member.update_role';
      userId: string;
      role: 'boss' | 'employee';
    }
  | {
      type: 'workspace.member.remove';
      userId: string;
    }
  | {
      type: 'workspace.create';
      workspace: {
        id?: string;
        name: string;
      };
    }
  | {
      type: 'workspace.invite';
      inviteeEmail: string;
      inviteeFeishuOpenId: string;
      role: 'boss' | 'employee';
    }
  | {
      type: 'workspace.invitation.accept';
      invitationId: string;
    }
  | {
      type: 'workspace.invitation.decline';
      invitationId: string;
    }
  | {
      type: 'workspace.leave';
      workspaceId: string;
    }
  | {
      type: 'task.create';
      task: {
        id?: string;
        listId?: string | null;
        title: string;
        description?: string;
        status?: 'todo' | 'doing' | 'done' | 'canceled' | 'draft';
        priority?: number;
        assigneeUserId?: string | 'me' | null;
        tags?: string[];
        sourceType?: 'human' | 'agent' | 'integration' | 'system';
        sourceRef?: string;
        rrule?: string | null;
        rruleTzid?: string | null;
        startAt?: string | null;
        dueAt?: string | null;
      estimatedMinutes?: number | null;
      parentTaskId?: string | null;
      notifyUserId?: string | 'me' | null;
      agentAssignment?: {
        agentId: string;
        assignmentType: 'solo' | 'collaborative';
      };
      };
    }
  | {
      type: 'task.update';
      taskId: string;
      patch: Partial<{
        listId: string | null;
        title: string;
        description: string;
        status: 'todo' | 'doing' | 'done' | 'canceled' | 'draft';
        priority: number;
        tags: string[];
        startAt: string | null;
        dueAt: string | null;
        estimatedMinutes: number | null;
        parentTaskId: string | null;
        rrule: string | null;
        rruleTzid: string | null;
        notifyUserId: string | 'me' | null;
      }>;
      expectedVersion?: number;
    }
  | {
      type: 'task.assign';
      taskId: string;
      userId: string | null;
      expectedVersion?: number;
    }
  | {
      type: 'task.watcher.add';
      taskId: string;
      userId: string;
    }
  | {
      type: 'task.watcher.remove';
      taskId: string;
      userId: string;
    }
  | {
      type: 'task.comment.add';
      taskId: string;
      body: string;
    }
  | {
      type: 'task.comment.remove';
      commentId: string;
    }
  | {
      type: 'task.dependency.add';
      blockerTaskId: string;
      blockedTaskId: string;
    }
  | {
      type: 'task.dependency.remove';
      blockerTaskId: string;
      blockedTaskId: string;
    }
  | {
      type: 'task.recurrence.modify_future';
      taskId: string;
      fromOccurrenceAt: string; // RFC3339, occurrence anchor for the new "future" task
      patch: Partial<{
        listId: string | null;
        title: string;
        description: string;
        priority: number;
        tags: string[];
        startAt: string | null;
        dueAt: string | null;
        estimatedMinutes: number | null;
        parentTaskId: string | null;
        rrule: string | null;
        rruleTzid: string | null;
      }>;
      expectedVersion?: number;
    }
  | {
      type: 'task.soft_delete';
      taskId: string;
      expectedVersion?: number;
    }
  | {
      type: 'task.restore';
      taskId: string;
      expectedVersion?: number;
    }
  | {
      // Irreversible delete. Intended for admin/owner only and always requires approval.
      type: 'task.hard_delete';
      taskId: string;
      expectedVersion?: number;
    }
  | {
      type: 'focus_session.start';
      session: {
        id?: string;
        taskId?: string | null;
        kind?: 'pomodoro' | 'break' | 'custom';
        title?: string;
        plannedSeconds?: number;
        startedAt?: string; // RFC3339; optional, defaults to now.
      };
    }
  | {
      type: 'focus_session.finish';
      sessionId: string;
      endedAt?: string; // RFC3339; optional, defaults to now.
      expectedVersion?: number;
    }
  | {
      type: 'focus_session.cancel';
      sessionId: string;
      endedAt?: string; // RFC3339; optional, defaults to now.
      expectedVersion?: number;
    }
  | {
      type: 'habit.create';
      habit: {
        id?: string;
        title: string;
        notes?: string;
        rrule?: string | null;
        rruleTzid?: string | null;
        targetPerDay?: number;
        unit?: string;
      };
    }
  | {
      type: 'habit.update';
      habitId: string;
      patch: Partial<{
        title: string;
        notes: string;
        rrule: string | null;
        rruleTzid: string | null;
        targetPerDay: number;
        unit: string;
      }>;
      expectedVersion?: number;
    }
  | {
      type: 'habit.archive';
      habitId: string;
      expectedVersion?: number;
    }
  | {
      type: 'habit.restore';
      habitId: string;
      expectedVersion?: number;
    }
  | {
      type: 'habit.entry.set';
      habitId: string;
      day: string; // YYYY-MM-DD
      count: number;
      status?: 'active' | 'skipped';
    }
  | {
      type: 'anniversary.create';
      anniversary: {
        id?: string;
        title: string;
        date: string; // YYYY-MM-DD
        tzid?: string | null;
        isYearly?: boolean;
        notes?: string;
      };
    }
  | {
      type: 'anniversary.update';
      anniversaryId: string;
      patch: Partial<{
        title: string;
        date: string;
        tzid: string | null;
        isYearly: boolean;
        notes: string;
      }>;
      expectedVersion?: number;
    }
  | {
      type: 'anniversary.soft_delete';
      anniversaryId: string;
      expectedVersion?: number;
    }
  | {
      type: 'anniversary.restore';
      anniversaryId: string;
      expectedVersion?: number;
    }
  | {
      type: 'task.link.add';
      taskId: string;
      link: { url: string; title?: string };
    }
  | {
      type: 'task.link.remove';
      linkId: string;
    }
  | {
      type: 'task.attachment.add';
      taskId: string;
      attachment: {
        url: string;
        title?: string;
        contentType?: string;
        bytes?: number;
      };
    }
  | {
      type: 'task.attachment.remove';
      attachmentId: string;
    }
  | {
      type: 'task.instance.set_status';
      taskId: string;
      occurrenceAt: string; // RFC3339
      status: 'todo' | 'done' | 'skipped';
    }
  | {
      type: 'task.instance.override';
      taskId: string;
      occurrenceAt: string; // RFC3339
      patch: Partial<{
        title: string;
        description: string;
      }>;
    }
  | {
      type: 'timeblock.create';
      timeblock: {
        id?: string;
        taskId?: string | null;
        title?: string;
        startAt: string; // RFC3339
        endAt: string; // RFC3339
      };
    }
  | {
      type: 'timeblock.update';
      timeblockId: string;
      patch: Partial<{
        taskId: string | null;
        title: string;
        startAt: string;
        endAt: string;
      }>;
      expectedVersion?: number;
    }
  | {
      type: 'timeblock.move';
      timeblockId: string;
      startAt: string; // RFC3339
      endAt: string; // RFC3339
      expectedVersion?: number;
    }
  | {
      type: 'timeblock.delete';
      timeblockId: string;
      expectedVersion?: number;
    }
  | {
      type: 'planning_preference.create';
      preference: {
        id?: string;
        name: string;
        isDefault?: boolean;
        workStart?: string;
        workEnd?: string;
        workDays?: string[];
        defaultTaskMinutes?: number;
        maxTasksPerDay?: number;
      };
    }
  | {
      type: 'planning_preference.update';
      preferenceId: string;
      patch: Partial<{
        name: string;
        isDefault: boolean;
        workStart: string;
        workEnd: string;
        workDays: string[];
        defaultTaskMinutes: number;
        maxTasksPerDay: number;
      }>;
      expectedVersion?: number;
    }
  | {
      type: 'planning_preference.delete';
      preferenceId: string;
    }
  | {
      type: 'unavailable_time.create';
      unavailable: {
        id?: string;
        title: string;
        rrule?: string | null;
        rruleTzid?: string | null;
        startTime: string;
        endTime: string;
        validFrom?: string | null;
        validUntil?: string | null;
      };
    }
  | {
      type: 'unavailable_time.update';
      unavailableId: string;
      patch: Partial<{
        title: string;
        rrule: string | null;
        rruleTzid: string | null;
        startTime: string;
        endTime: string;
        validFrom: string | null;
        validUntil: string | null;
      }>;
      expectedVersion?: number;
    }
  | {
      type: 'unavailable_time.delete';
      unavailableId: string;
    }
  | {
      type: 'reminder.create';
      taskId: string;
      kind: 'absolute' | 'relative_due';
      remindAt?: string; // absolute
      offsetMinutes?: number; // relative_due
      tzid?: string;
    }
  | {
      type: 'reminder.cancel';
      reminderId: string;
    }
  | {
      type: 'reminder.retry';
      reminderId: string;
    }
  | {
      type: 'notification_settings.update';
      patch: Partial<{
        remindersEnabled: boolean;
        approvalsEnabled: boolean;
        agentFailuresEnabled: boolean;
        syncFailuresEnabled: boolean;
        dndEnabled: boolean;
        // Minutes since midnight in the configured tzid. Example: 22:00 => 1320.
        dndStartMin: number | null;
        dndEndMin: number | null;
        tzid: string | null;
      }>;
    }
  | {
      type: 'user_notification_settings.update';
      patch: Partial<{
        defaultReminderOffsetMinutes: number | null;
        emailEnabled: boolean;
        pushEnabled: boolean;
        dndEnabled: boolean;
        dndStartMin: number | null;
        dndEndMin: number | null;
        tzid: string | null;
      }>;
    }
  | {
      type: 'device_notification_settings.update';
      deviceId: string;
      patch: Partial<{
        pushEnabled: boolean;
        dndOverride: boolean;
      }>;
    }
  | {
      type: 'approval_settings.update';
      patch: Partial<{
        approverRoles: Array<'boss' | 'employee'>;
        approverUserIds: string[]; // UUIDs
        allowSelfApprove: boolean;
        defaultTtlMinutes: number | null;
        defaultSlaMinutes: number | null;
        escalateAfterMinutes: number | null;
      }>;
    }
  | {
      type: 'workflow.create';
      workflow: {
        id?: string;
        name: string;
        enabled?: boolean;
        trigger: any;
        actions: any;
        maxRunsPerHour?: number;
      };
    }
  | {
      type: 'workflow.update';
      workflowId: string;
      patch: Partial<{
        name: string;
        enabled: boolean;
        trigger: any;
        actions: any;
        maxRunsPerHour: number;
      }>;
    }
  | {
      type: 'workflow.delete';
      workflowId: string;
    }
  | {
      type: 'webhook.subscription.create';
      subscription: {
        id?: string;
        name: string;
        url: string;
        secret: string;
        eventTypes: string[];
        enabled?: boolean;
      };
    }
  | {
      type: 'webhook.subscription.update';
      subscriptionId: string;
      patch: Partial<{
        name: string;
        url: string;
        secret: string;
        eventTypes: string[];
        enabled: boolean;
      }>;
    }
  | {
      type: 'webhook.subscription.delete';
      subscriptionId: string;
    }
  | {
      type: 'notification.ack';
      notificationId: string;
    };

export type ComputedDiff = {
  summary: {
    affected: number;
    byType: Record<string, number>;
  };
  items: Array<{
    resourceType:
      | 'list'
      | 'list_member'
      | 'task'
      | 'workspace_member'
      | 'agent_run'
      | 'task_instance'
      | 'time_block'
      | 'notification_settings'
      | 'user_notification_settings'
      | 'device_notification_settings'
      | 'approval_settings'
      | 'workflow'
      | 'webhook_subscription'
      | 'reminder'
      | 'task_link'
      | 'task_attachment'
      | 'task_watcher'
      | 'task_comment'
      | 'task_dependency'
      | 'planning_preference'
      | 'unavailable_time';
    resourceId: string;
    opType: string;
    before: unknown;
    after: unknown;
  }>;
};

export const changesets = pgTable(
  'changesets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    actorType: actorTypeEnum('actor_type').notNull(),
    actorId: uuid('actor_id').notNull(),
    agentRunId: uuid('agent_run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
    idempotencyKey: text('idempotency_key').notNull(),
    operations: jsonb('operations').$type<Operation[]>().notNull(),
    computedDiff: jsonb('computed_diff').$type<ComputedDiff>().notNull(),
    riskScore: integer('risk_score').notNull().default(0),
    policyDecision: policyDecisionEnum('policy_decision').notNull(),
    policyReason: text('policy_reason').notNull().default(''),
    status: changesetStatusEnum('status').notNull().default('proposed'),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    idemUq: uniqueIndex('changesets_idem_uq').on(
      t.workspaceId,
      t.actorType,
      t.actorId,
      t.idempotencyKey
    ),
    byWorkspace: index('changesets_workspace_idx').on(t.workspaceId),
    byRun: index('changesets_agent_run_idx').on(t.agentRunId)
  })
);

export const approvals = pgTable(
  'approvals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    changesetId: uuid('changeset_id')
      .notNull()
      .references(() => changesets.id, { onDelete: 'cascade' }),
    decision: approvalDecisionEnum('decision').notNull().default('pending'),
    decidedByUserId: uuid('decided_by_user_id').references(() => users.id, {
      onDelete: 'set null'
    }),
    reason: text('reason').notNull().default(''),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    slaDueAt: timestamp('sla_due_at', { withTimezone: true }),
    slaBreached: boolean('sla_breached').notNull().default(false),
    escalateAt: timestamp('escalate_at', { withTimezone: true }),
    escalatedAt: timestamp('escalated_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp('decided_at', { withTimezone: true })
  },
  (t) => ({
    byWorkspace: index('approvals_workspace_idx').on(t.workspaceId),
    byChangeset: uniqueIndex('approvals_changeset_uq').on(t.changesetId),
    byDecision: index('approvals_decision_idx').on(t.workspaceId, t.decision),
    byExpires: index('approvals_expires_at_idx').on(t.workspaceId, t.decision, t.expiresAt),
    byEscalate: index('approvals_escalate_at_idx').on(t.workspaceId, t.decision, t.escalateAt, t.escalatedAt)
  })
);

export const workspaceApprovalSettings = pgTable(
  'workspace_approval_settings',
  {
    workspaceId: uuid('workspace_id')
      .primaryKey()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    approverRoles: jsonb('approver_roles')
      .$type<Array<'boss' | 'employee'>>()
      .notNull()
      .default(['boss'] as any),
    approverUserIds: jsonb('approver_user_ids').$type<string[]>().notNull().default([]),
    allowSelfApprove: boolean('allow_self_approve').notNull().default(false),
    defaultTtlMinutes: integer('default_ttl_minutes'),
    defaultSlaMinutes: integer('default_sla_minutes'),
    escalateAfterMinutes: integer('escalate_after_minutes'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('workspace_approval_settings_workspace_idx').on(t.workspaceId)
  })
);

// Audit retention settings per workspace
export const workspaceAuditSettings = pgTable(
  'workspace_audit_settings',
  {
    workspaceId: uuid('workspace_id')
      .primaryKey()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    retentionDays: integer('retention_days').notNull().default(90), // Default 90 days
    autoDeleteEnabled: boolean('auto_delete_enabled').notNull().default(true),
    lastCleanupAt: timestamp('last_cleanup_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('workspace_audit_settings_workspace_idx').on(t.workspaceId)
  })
);

export const workflows = pgTable(
  'workflows',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    trigger: jsonb('trigger').$type<any>().notNull(),
    actions: jsonb('actions').$type<any>().notNull(),
    maxRunsPerHour: integer('max_runs_per_hour').notNull().default(60),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('workflows_workspace_idx').on(t.workspaceId, t.enabled, t.createdAt)
  })
);

export const workflowRuns = pgTable(
  'workflow_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    triggerOutboxEventId: integer('trigger_outbox_event_id'),
    triggerEventType: text('trigger_event_type'),
    status: text('status').notNull().default('running'),
    createdChangesetId: uuid('created_changeset_id').references(() => changesets.id, { onDelete: 'set null' }),
    createdAgentRunId: uuid('created_agent_run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
    createdNotificationIds: jsonb('created_notification_ids').$type<string[]>().notNull().default([]),
    error: text('error'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('workflow_runs_workspace_idx').on(t.workspaceId, t.startedAt),
    byWorkflow: index('workflow_runs_workflow_idx').on(t.workspaceId, t.workflowId, t.startedAt),
    triggerUq: uniqueIndex('workflow_runs_trigger_uq').on(t.workspaceId, t.workflowId, t.triggerOutboxEventId)
  })
);

export const webhookSubscriptions = pgTable(
  'webhook_subscriptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    url: text('url').notNull(),
    secret: text('secret').notNull(),
    eventTypes: jsonb('event_types').$type<string[]>().notNull().default([]),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('webhook_subscriptions_workspace_idx').on(t.workspaceId, t.enabled, t.createdAt)
  })
);

export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    subscriptionId: uuid('subscription_id')
      .notNull()
      .references(() => webhookSubscriptions.id, { onDelete: 'cascade' }),
    outboxEventId: integer('outbox_event_id'),
    eventType: text('event_type').notNull(),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: text('last_error'),
    responseStatus: integer('response_status'),
    responseBody: text('response_body'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    dueIdx: index('webhook_deliveries_due_idx').on(t.workspaceId, t.status, t.nextAttemptAt),
    bySub: index('webhook_deliveries_sub_idx').on(t.workspaceId, t.subscriptionId, t.createdAt),
    dedupeUq: uniqueIndex('webhook_deliveries_dedupe_uq').on(t.workspaceId, t.subscriptionId, t.outboxEventId)
  })
);

export const embeddings = pgTable(
  'embeddings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    resourceType: text('resource_type').notNull(),
    resourceId: uuid('resource_id').notNull(),
    model: text('model').notNull().default('fake-v1'),
    dims: integer('dims').notNull().default(32),
    vector: jsonb('vector').$type<number[]>().notNull(),
    contentHash: text('content_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    resourceUq: uniqueIndex('embeddings_resource_uq').on(t.workspaceId, t.resourceType, t.resourceId, t.model),
    byWorkspace: index('embeddings_workspace_idx').on(t.workspaceId, t.resourceType, t.updatedAt)
  })
);

export const auditEvents = pgTable(
  'audit_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    actorType: actorTypeEnum('actor_type').notNull(),
    actorId: uuid('actor_id').notNull(),
    requestId: uuid('request_id').notNull(),
    changesetId: uuid('changeset_id').references(() => changesets.id, {
      onDelete: 'set null'
    }),
    agentRunId: uuid('agent_run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
    eventType: text('event_type').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceId: uuid('resource_id').notNull(),
    before: jsonb('before').$type<unknown>(),
    after: jsonb('after').$type<unknown>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('audit_events_workspace_idx').on(t.workspaceId),
    byResource: index('audit_events_resource_idx').on(
      t.workspaceId,
      t.resourceType,
      t.resourceId
    )
  })
);

export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    eventType: text('event_type').notNull(),
    aggregateType: text('aggregate_type').notNull(),
    aggregateId: uuid('aggregate_id').notNull(),
    payload: jsonb('payload').$type<unknown>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('outbox_events_workspace_idx').on(t.workspaceId, t.id),
    byType: index('outbox_events_type_idx').on(t.workspaceId, t.eventType)
  })
);

export const outboxConsumers = pgTable(
  'outbox_consumers',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    consumer: text('consumer').notNull(),
    cursor: integer('cursor').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: text('last_error'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    pk: primaryKey({ columns: [t.workspaceId, t.consumer], name: 'outbox_consumers_pk' }),
    dueIdx: index('outbox_consumers_due_idx').on(t.consumer, t.nextAttemptAt)
  })
);

export const reminders = pgTable(
  'reminders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').notNull(),
    kind: text('kind').notNull(), // 'absolute' | 'relative_due'
    remindAt: timestamp('remind_at', { withTimezone: true }).notNull(),
    offsetMinutes: integer('offset_minutes'),
    tzid: text('tzid'),
    status: text('status').notNull().default('scheduled'), // scheduled|sent|acked|canceled|dead
    dedupeKey: text('dedupe_key').notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('reminders_workspace_idx').on(t.workspaceId),
    bySchedule: index('reminders_schedule_idx').on(t.workspaceId, t.status, t.nextAttemptAt),
    dedupeUq: uniqueIndex('reminders_dedupe_uq').on(t.workspaceId, t.dedupeKey),
    taskFk: foreignKey({
      columns: [t.workspaceId, t.taskId],
      foreignColumns: [tasks.workspaceId, tasks.id],
      name: 'reminders_workspace_task_fk'
    })
  })
);

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    type: text('type').notNull().default('reminder'),
    resourceType: text('resource_type').notNull().default('task'),
    resourceId: uuid('resource_id').notNull(),
    payload: jsonb('payload').$type<unknown>().notNull(),
    status: text('status').notNull().default('pending'), // pending|acked
    dedupeKey: text('dedupe_key').notNull(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    ackedAt: timestamp('acked_at', { withTimezone: true }),
    ackedByUserId: uuid('acked_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('notifications_workspace_idx').on(t.workspaceId),
    byStatus: index('notifications_status_idx').on(t.workspaceId, t.status, t.createdAt),
    dedupeUq: uniqueIndex('notifications_dedupe_uq').on(t.workspaceId, t.dedupeKey)
  })
);

export const workspaceNotificationSettings = pgTable(
  'workspace_notification_settings',
  {
    workspaceId: uuid('workspace_id')
      .primaryKey()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    remindersEnabled: boolean('reminders_enabled').notNull().default(true),
    approvalsEnabled: boolean('approvals_enabled').notNull().default(true),
    agentFailuresEnabled: boolean('agent_failures_enabled').notNull().default(true),
    syncFailuresEnabled: boolean('sync_failures_enabled').notNull().default(true),
    dndEnabled: boolean('dnd_enabled').notNull().default(false),
    dndStartMin: integer('dnd_start_min'),
    dndEndMin: integer('dnd_end_min'),
    tzid: text('tzid'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('workspace_notification_settings_workspace_idx').on(t.workspaceId)
  })
);

// User-level notification preferences (overrides workspace defaults)
export const userNotificationSettings = pgTable(
  'user_notification_settings',
  {
    userId: uuid('user_id')
      .primaryKey()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    defaultReminderOffsetMinutes: integer('default_reminder_offset_minutes'),
    emailEnabled: boolean('email_enabled').notNull().default(true),
    pushEnabled: boolean('push_enabled').notNull().default(true),
    dndEnabled: boolean('dnd_enabled').notNull().default(false),
    dndStartMin: integer('dnd_start_min'),
    dndEndMin: integer('dnd_end_min'),
    tzid: text('tzid'),
    // Event type preferences: { "task.due": { push: true, email: true }, "approval.created": { push: true, email: false }, ... }
    eventTypePreferences: jsonb('event_type_preferences')
      .$type<Record<string, { push?: boolean; email?: boolean }>>()
      .default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byUser: index('user_notification_settings_user_idx').on(t.userId)
  })
);

// Device-level notification overrides
export const deviceNotificationSettings = pgTable(
  'device_notification_settings',
  {
    deviceId: uuid('device_id')
      .primaryKey()
      .notNull()
      .references(() => pushDevices.id, { onDelete: 'cascade' }),
    pushEnabled: boolean('push_enabled').notNull().default(true),
    dndOverride: boolean('dnd_override').notNull().default(false), // If true, bypass user DND on this device
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byDevice: index('device_notification_settings_device_idx').on(t.deviceId)
  })
);

export const pushDevices = pgTable(
  'push_devices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    provider: text('provider').notNull().default('dev'), // dev|fcm|apns
    platform: text('platform').notNull().default('unknown'), // ios|android|web|unknown
    token: text('token').notNull(),
    label: text('label'),
    enabled: boolean('enabled').notNull().default(true),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    tokenUq: uniqueIndex('push_devices_token_uq').on(t.workspaceId, t.provider, t.token),
    byWorkspace: index('push_devices_workspace_idx').on(t.workspaceId, t.enabled, t.createdAt),
    byUser: index('push_devices_user_idx').on(t.workspaceId, t.userId, t.enabled)
  })
);

export const pushDeliveries = pgTable(
  'push_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    notificationId: uuid('notification_id')
      .notNull()
      .references(() => notifications.id, { onDelete: 'cascade' }),
    deviceId: uuid('device_id')
      .notNull()
      .references(() => pushDevices.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    status: text('status').notNull().default('pending'), // pending|sent|failed
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
    ,
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    uq: uniqueIndex('push_deliveries_uq').on(t.workspaceId, t.notificationId, t.deviceId),
    byStatus: index('push_deliveries_status_idx').on(t.workspaceId, t.status, t.createdAt),
    byRetry: index('push_deliveries_retry_idx').on(t.workspaceId, t.status, t.nextAttemptAt)
  })
);

// SMTP configuration for workspace
export const smtpSettings = pgTable(
  'smtp_settings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    host: text('host').notNull(),
    port: integer('port').notNull().default(587),
    secure: boolean('secure').notNull().default(false), // Use TLS
    username: text('username'),
    password: text('password'), // Encrypted at rest recommended
    fromAddress: text('from_address').notNull(),
    fromName: text('from_name'),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: uniqueIndex('smtp_settings_workspace_uq').on(t.workspaceId)
  })
);

// AI Settings per workspace (for AI-assisted features like inbox organization)
export const workspaceAiSettings = pgTable(
  'workspace_ai_settings',
  {
    workspaceId: uuid('workspace_id')
      .primaryKey()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    // Provider: deepseek, qwen, kimi, glm, minimax, custom
    provider: text('provider').notNull().default('deepseek'),
    // Model name (e.g., deepseek-chat, qwen-turbo, etc.)
    model: text('model'),
    // API base URL (for custom endpoints)
    apiBaseUrl: text('api_base_url'),
    // Encrypted API key (using AES-256-GCM)
    encryptedApiKey: text('encrypted_api_key'),
    // Key encryption metadata (IV, auth tag, etc.)
    keyEncryptionMeta: jsonb('key_encryption_meta').$type<{ iv: string; authTag: string; keyVersion?: number }>(),
    // Whether AI features are enabled
    enabled: boolean('enabled').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    byWorkspace: index('workspace_ai_settings_workspace_idx').on(t.workspaceId)
  })
);

// Email delivery records
export const emailDeliveries = pgTable(
  'email_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    notificationId: uuid('notification_id')
      .notNull()
      .references(() => notifications.id, { onDelete: 'cascade' }),
    toAddress: text('to_address').notNull(),
    subject: text('subject').notNull(),
    bodyText: text('body_text'),
    bodyHtml: text('body_html'),
    status: text('status').notNull().default('pending'), // pending|sent|failed
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    uq: uniqueIndex('email_deliveries_uq').on(t.workspaceId, t.notificationId, t.toAddress),
    byStatus: index('email_deliveries_status_idx').on(t.workspaceId, t.status, t.createdAt),
    byRetry: index('email_deliveries_retry_idx').on(t.workspaceId, t.status, t.nextAttemptAt)
  })
);
