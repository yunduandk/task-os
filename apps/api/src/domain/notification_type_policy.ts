export const ALLOWED_NOTIFICATION_TYPES = [
  'approval_decision',
  'reminder',
  'task.assigned',
  'task.notify',
  'task.watcher.added',
  'task.completed',
  'agent_failure',
  'agent_run_failed',
  'sync_failure',
  'comment_mention',
  'workspace.invitation'
] as const;

const ALLOWED_NOTIFICATION_TYPE_SET = new Set<string>(ALLOWED_NOTIFICATION_TYPES);
const REQUIRED_RECIPIENT_NOTIFICATION_TYPE_SET = new Set<string>(ALLOWED_NOTIFICATION_TYPES);

export function shouldCreateNotificationType(type: string): boolean {
  return ALLOWED_NOTIFICATION_TYPE_SET.has(type);
}

export function requiresNotificationRecipient(type: string): boolean {
  return REQUIRED_RECIPIENT_NOTIFICATION_TYPE_SET.has(type);
}

export function getNotificationRecipientUserId(notification: {
  userId?: string | null;
  payload?: unknown;
}): string | null {
  if (typeof notification.userId === 'string' && notification.userId.trim()) {
    return notification.userId.trim();
  }
  const payload = (notification.payload ?? {}) as Record<string, unknown>;
  const recipient = payload.recipient_user_id ?? payload.recipientUserId ?? payload.user_id;
  if (typeof recipient !== 'string') return null;
  const value = recipient.trim();
  return value || null;
}
