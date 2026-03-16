import type { createDb } from '../db/client.js';
import type * as schema from '../db/schema.js';

// Database type - infer from createDb return type
export type Db = ReturnType<typeof createDb>['db'];

// Infer table types from schema
export type Workspace = typeof schema.workspaces.$inferSelect;
export type NewWorkspace = typeof schema.workspaces.$inferInsert;

export type User = typeof schema.users.$inferSelect;
export type NewUser = typeof schema.users.$inferInsert;

export type WorkspaceMember = typeof schema.workspaceMembers.$inferSelect;
export type NewWorkspaceMember = typeof schema.workspaceMembers.$inferInsert;

export type Task = typeof schema.tasks.$inferSelect;
export type NewTask = typeof schema.tasks.$inferInsert;

export type List = typeof schema.lists.$inferSelect;
export type NewList = typeof schema.lists.$inferInsert;

export type AuthToken = typeof schema.authTokens.$inferSelect;
export type NewAuthToken = typeof schema.authTokens.$inferInsert;

export type AgentPrincipal = typeof schema.agentPrincipals.$inferSelect;
export type NewAgentPrincipal = typeof schema.agentPrincipals.$inferInsert;

export type Agent = typeof schema.agents.$inferSelect;
export type NewAgent = typeof schema.agents.$inferInsert;

export type AgentRun = typeof schema.agentRuns.$inferSelect;
export type NewAgentRun = typeof schema.agentRuns.$inferInsert;

export type AgentTaskAssignment = typeof schema.agentTaskAssignments.$inferSelect;
export type NewAgentTaskAssignment = typeof schema.agentTaskAssignments.$inferInsert;

export type ChangeSet = typeof schema.changesets.$inferSelect;
export type NewChangeSet = typeof schema.changesets.$inferInsert;

export type Approval = typeof schema.approvals.$inferSelect;
export type NewApproval = typeof schema.approvals.$inferInsert;

export type AuditEvent = typeof schema.auditEvents.$inferSelect;
export type NewAuditEvent = typeof schema.auditEvents.$inferInsert;

export type Notification = typeof schema.notifications.$inferSelect;
export type NewNotification = typeof schema.notifications.$inferInsert;

export type Reminder = typeof schema.reminders.$inferSelect;
export type NewReminder = typeof schema.reminders.$inferInsert;

export type TimeBlock = typeof schema.timeBlocks.$inferSelect;
export type NewTimeBlock = typeof schema.timeBlocks.$inferInsert;

export type FocusSession = typeof schema.focusSessions.$inferSelect;
export type NewFocusSession = typeof schema.focusSessions.$inferInsert;

export type Habit = typeof schema.habits.$inferSelect;
export type NewHabit = typeof schema.habits.$inferInsert;

export type HabitEntry = typeof schema.habitEntries.$inferSelect;
export type NewHabitEntry = typeof schema.habitEntries.$inferInsert;

export type WebhookSubscription = typeof schema.webhookSubscriptions.$inferSelect;
export type NewWebhookSubscription = typeof schema.webhookSubscriptions.$inferInsert;

export type WebhookDelivery = typeof schema.webhookDeliveries.$inferSelect;
export type NewWebhookDelivery = typeof schema.webhookDeliveries.$inferInsert;

export type PushDevice = typeof schema.pushDevices.$inferSelect;
export type NewPushDevice = typeof schema.pushDevices.$inferInsert;

export type PushDelivery = typeof schema.pushDeliveries.$inferSelect;
export type NewPushDelivery = typeof schema.pushDeliveries.$inferInsert;

export type SmtpSettings = typeof schema.smtpSettings.$inferSelect;
export type NewSmtpSettings = typeof schema.smtpSettings.$inferInsert;

export type EmailDelivery = typeof schema.emailDeliveries.$inferSelect;
export type NewEmailDelivery = typeof schema.emailDeliveries.$inferInsert;

export type Workflow = typeof schema.workflows.$inferSelect;
export type NewWorkflow = typeof schema.workflows.$inferInsert;

export type WorkflowRun = typeof schema.workflowRuns.$inferSelect;
export type NewWorkflowRun = typeof schema.workflowRuns.$inferInsert;

export type WorkspaceNotificationSettings = typeof schema.workspaceNotificationSettings.$inferSelect;
export type NewWorkspaceNotificationSettings = typeof schema.workspaceNotificationSettings.$inferInsert;

export type UserNotificationSettings = typeof schema.userNotificationSettings.$inferSelect;
export type NewUserNotificationSettings = typeof schema.userNotificationSettings.$inferInsert;

export type DeviceNotificationSettings = typeof schema.deviceNotificationSettings.$inferSelect;
export type NewDeviceNotificationSettings = typeof schema.deviceNotificationSettings.$inferInsert;

export type WorkspaceApprovalSettings = typeof schema.workspaceApprovalSettings.$inferSelect;
export type NewWorkspaceApprovalSettings = typeof schema.workspaceApprovalSettings.$inferInsert;

export type WorkspaceAuditSettings = typeof schema.workspaceAuditSettings.$inferSelect;
export type NewWorkspaceAuditSettings = typeof schema.workspaceAuditSettings.$inferInsert;

export type TaskWatcher = typeof schema.taskWatchers.$inferSelect;
export type NewTaskWatcher = typeof schema.taskWatchers.$inferInsert;

export type TaskComment = typeof schema.taskComments.$inferSelect;
export type NewTaskComment = typeof schema.taskComments.$inferInsert;

export type TaskDependency = typeof schema.taskDependencies.$inferSelect;
export type NewTaskDependency = typeof schema.taskDependencies.$inferInsert;

export type TaskLink = typeof schema.taskLinks.$inferSelect;
export type NewTaskLink = typeof schema.taskLinks.$inferInsert;

export type TaskAttachment = typeof schema.taskAttachments.$inferSelect;
export type NewTaskAttachment = typeof schema.taskAttachments.$inferInsert;

export type TaskInstanceOverride = typeof schema.taskInstanceOverrides.$inferSelect;
export type NewTaskInstanceOverride = typeof schema.taskInstanceOverrides.$inferInsert;

export type ListMember = typeof schema.listMembers.$inferSelect;
export type NewListMember = typeof schema.listMembers.$inferInsert;

export type OutboxEvent = typeof schema.outboxEvents.$inferSelect;
export type NewOutboxEvent = typeof schema.outboxEvents.$inferInsert;

export type Embedding = typeof schema.embeddings.$inferSelect;
export type NewEmbedding = typeof schema.embeddings.$inferInsert;

export type Anniversary = typeof schema.anniversaries.$inferSelect;
export type NewAnniversary = typeof schema.anniversaries.$inferInsert;

export type PlanningPreferences = typeof schema.planningPreferences.$inferSelect;
export type NewPlanningPreferences = typeof schema.planningPreferences.$inferInsert;

export type UnavailableTime = typeof schema.unavailableTimes.$inferSelect;
export type NewUnavailableTime = typeof schema.unavailableTimes.$inferInsert;

export type CommentMention = typeof schema.commentMentions.$inferSelect;
export type NewCommentMention = typeof schema.commentMentions.$inferInsert;
