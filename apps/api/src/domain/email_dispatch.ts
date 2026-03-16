import { and, eq, inArray, isNull } from 'drizzle-orm';
import * as nodemailer from 'nodemailer';

import type { Actor } from '../http/auth.js';
import { notifications, users, tasks, emailDeliveries, smtpSettings, userNotificationSettings, workspaces, workspaceMembers } from '../db/schema.js';
import { incCounter } from '../obs/metrics.js';
import { decrypt } from '../lib/crypto.js';
import { verificationCodeEmailHtml, verificationCodeEmailText } from './email_templates.js';
import { getNotificationRecipientUserId } from './notification_type_policy.js';

function clamp(n: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, n));
}

function backoffMs(attempts: number): number {
  const n = Math.max(0, Math.min(10, attempts));
  return Math.min(60 * 60_000, Math.pow(2, n) * 1000);
}

export interface EmailMessage {
  to: string;
  subject: string;
  text?: string;
  html?: string;
}

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  username?: string;
  password?: string;
  fromAddress: string;
  fromName?: string;
}

function createTransporter(config: SmtpConfig) {
  return nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: config.username ? {
      user: config.username,
      pass: config.password ?? ''
    } : undefined,
    tls: {
      rejectUnauthorized: true
    }
  });
}

function getEmailSubject(notificationType: string, taskTitle?: string): string {
  switch (notificationType) {
    case 'reminder':
      return taskTitle ? `提醒: ${taskTitle}` : '任务提醒';
    case 'approval':
    case 'approval_request':
      return '审批请求';
    case 'approval_escalation':
      return '[紧急] 审批升级请求';
    case 'approval_sla_breach':
      return '[警告] 审批 SLA 违约';
    case 'agent_failure':
      return 'Agent 执行失败';
    case 'sync_failure':
      return '同步失败';
    default:
      return '新通知';
  }
}

function getEmailBody(notificationType: string, taskTitle?: string, payload?: any): { text: string; html: string } {
  let text = '';
  let html = '';

  switch (notificationType) {
    case 'reminder':
      text = taskTitle
        ? `您有一个任务需要关注: ${taskTitle}\n\n请登录查看详情。`
        : '您有一条新的任务提醒。\n\n请登录查看详情。';
      html = taskTitle
        ? `<p>您有一个任务需要关注: <strong>${escapeHtml(taskTitle)}</strong></p><p>请登录查看详情。</p>`
        : '<p>您有一条新的任务提醒。</p><p>请登录查看详情。</p>';
      break;
    case 'approval':
    case 'approval_request':
      text = '您有一个新的审批请求等待处理。\n\n请登录进行审批。';
      html = '<p>您有一个新的审批请求等待处理。</p><p>请登录进行审批。</p>';
      break;
    case 'approval_escalation':
      text = '有一个审批请求已升级，需要您的关注。\n\n请尽快处理。';
      html = '<p>有一个审批请求已<strong>升级</strong>，需要您的关注。</p><p>请尽快处理。</p>';
      break;
    case 'approval_sla_breach':
      text = '警告：审批请求的 SLA 已违约。\n\n请立即处理。';
      html = '<p><strong>警告</strong>：审批请求的 SLA 已违约。</p><p>请立即处理。</p>';
      break;
    case 'agent_failure':
      text = `Agent 执行失败: ${payload?.error ?? '未知错误'}\n\n请登录查看详情。`;
      html = `<p>Agent 执行失败: ${escapeHtml(payload?.error ?? '未知错误')}</p><p>请登录查看详情。</p>`;
      break;
    case 'sync_failure':
      text = '数据同步失败，请检查您的客户端连接。\n\n请登录查看详情。';
      html = '<p>数据同步失败，请检查您的客户端连接。</p><p>请登录查看详情。</p>';
      break;
    default:
      text = '您有一条新通知。\n\n请登录查看详情。';
      html = '<p>您有一条新通知。</p><p>请登录查看详情。</p>';
  }

  return { text, html };
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export async function dispatchEmailForNotifications(opts: {
  db: any;
  actor: Actor;
  notificationIds: string[];
  maxEmails?: number;
}): Promise<{
  attempted: number;
  sent: number;
  failed: number;
  skipped: number;
}> {
  const maxEmails = clamp(Number(opts.maxEmails ?? 20), 1, 200);
  if (!opts.notificationIds.length) return { attempted: 0, sent: 0, failed: 0, skipped: 0 };

  // Check if SMTP is configured
  const [smtpConfig] = await opts.db
    .select()
    .from(smtpSettings)
    .where(and(eq(smtpSettings.workspaceId, opts.actor.workspaceId), eq(smtpSettings.enabled, true)))
    .limit(1);

  if (!smtpConfig) {
    return { attempted: 0, sent: 0, failed: 0, skipped: opts.notificationIds.length };
  }

  // Get notifications
  const notifRows = await opts.db
    .select()
    .from(notifications)
    .where(and(eq(notifications.workspaceId, opts.actor.workspaceId), inArray(notifications.id, opts.notificationIds)));
  const notifs = (notifRows ?? []) as any[];
  if (!notifs.length) return { attempted: 0, sent: 0, failed: 0, skipped: 0 };

  const recipientByNotificationId = new Map<string, string>();
  for (const notification of notifs) {
    const recipientUserId = getNotificationRecipientUserId(notification);
    if (recipientUserId) recipientByNotificationId.set(String(notification.id), recipientUserId);
  }
  const userIds = Array.from(new Set(recipientByNotificationId.values()));
  const userRows = userIds.length
    ? await opts.db.select().from(users).where(inArray(users.id, userIds))
    : [];
  const emailByUserId = new Map<string, string>();
  for (const u of userRows as any[]) {
    emailByUserId.set(u.id, u.email);
  }

  // Get user notification settings to check emailEnabled
  const settingsRows = userIds.length
    ? await opts.db.select().from(userNotificationSettings).where(inArray(userNotificationSettings.userId, userIds))
    : [];
  const emailEnabledByUserId = new Map<string, boolean>();
  for (const s of settingsRows as any[]) {
    emailEnabledByUserId.set(s.userId, s.emailEnabled ?? true);
  }

  // Fetch task titles for reminder notifications
  const taskIds = Array.from(new Set(notifs.filter(n => n.resourceType === 'task').map(n => n.resourceId)));
  const taskRows = taskIds.length
    ? await opts.db
        .select({ id: tasks.id, title: tasks.title })
        .from(tasks)
        .where(and(eq(tasks.workspaceId, opts.actor.workspaceId), inArray(tasks.id, taskIds)))
    : [];
  const titleByTaskId = new Map<string, string>();
  for (const t of taskRows as any[]) titleByTaskId.set(t.id, t.title);

  const config: SmtpConfig = {
    host: smtpConfig.host,
    port: smtpConfig.port ?? 587,
    secure: smtpConfig.secure ?? false,
    username: smtpConfig.username ?? undefined,
    password: smtpConfig.password ? decrypt(smtpConfig.password) : undefined,
    fromAddress: smtpConfig.fromAddress,
    fromName: smtpConfig.fromName ?? undefined
  };

  const transporter = createTransporter(config);

  let attempted = 0;
  let sent = 0;
  let failed = 0;
  let skipped = 0;

  for (const n of notifs.slice(0, maxEmails)) {
    // Get recipient email
    let toEmail: string | undefined;
    const recipientUserId = recipientByNotificationId.get(String(n.id));
    if (recipientUserId) {
      const emailEnabled = emailEnabledByUserId.get(recipientUserId) ?? true;
      if (!emailEnabled) {
        skipped += 1;
        continue;
      }
      toEmail = emailByUserId.get(recipientUserId);
    }

    if (!toEmail) {
      skipped += 1;
      continue;
    }

    const taskTitle = n.resourceType === 'task' ? titleByTaskId.get(n.resourceId) : undefined;
    const subject = getEmailSubject(n.type, taskTitle);
    const { text, html } = getEmailBody(n.type, taskTitle, n.payload);

    // Check if we already sent this email
    const [existing] = await opts.db
      .select()
      .from(emailDeliveries)
      .where(
        and(
          eq(emailDeliveries.workspaceId, opts.actor.workspaceId),
          eq(emailDeliveries.notificationId, n.id),
          eq(emailDeliveries.toAddress, toEmail)
        )
      )
      .limit(1);

    if (existing && existing.status === 'sent') {
      continue;
    }

    attempted += 1;
    const nextAttempts = existing ? Number(existing.attempts ?? 0) + 1 : 1;
    const now = new Date();

    try {
      const info = await transporter.sendMail({
        from: config.fromName ? `"${config.fromName}" <${config.fromAddress}>` : config.fromAddress,
        to: toEmail,
        subject,
        text,
        html: `<html><body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">${html}</body></html>`
      });

      sent += 1;
      incCounter('task_os_email_deliveries_total', { status: 'sent' }, 1);

      await opts.db
        .insert(emailDeliveries)
        .values({
          workspaceId: opts.actor.workspaceId,
          notificationId: n.id,
          toAddress: toEmail,
          subject,
          bodyText: text,
          bodyHtml: html,
          status: 'sent',
          attempts: nextAttempts,
          lastError: null,
          nextAttemptAt: now,
          sentAt: now
        })
        .onConflictDoUpdate({
          target: [emailDeliveries.workspaceId, emailDeliveries.notificationId, emailDeliveries.toAddress],
          set: { status: 'sent', attempts: nextAttempts, lastError: null, nextAttemptAt: now, sentAt: now, updatedAt: now }
        });
    } catch (err: any) {
      failed += 1;
      incCounter('task_os_email_deliveries_total', { status: 'failed' }, 1);
      const errorMsg = err?.message ?? 'Unknown error';
      const next = new Date(Date.now() + backoffMs(nextAttempts));

      await opts.db
        .insert(emailDeliveries)
        .values({
          workspaceId: opts.actor.workspaceId,
          notificationId: n.id,
          toAddress: toEmail,
          subject,
          bodyText: text,
          bodyHtml: html,
          status: 'failed',
          attempts: nextAttempts,
          lastError: errorMsg,
          nextAttemptAt: next
        })
        .onConflictDoUpdate({
          target: [emailDeliveries.workspaceId, emailDeliveries.notificationId, emailDeliveries.toAddress],
          set: { status: 'failed', attempts: nextAttempts, lastError: errorMsg, nextAttemptAt: next, updatedAt: now }
        });
    }
  }

  return { attempted, sent, failed, skipped };
}

// Retry tick for failed email deliveries
export async function tickEmailDeliveries(opts: {
  db: any;
  limit?: number;
}): Promise<{ processed: number; sent: number; failed: number }> {
  const limit = clamp(opts.limit ?? 50, 1, 200);
  const now = new Date();

  // Find pending/failed deliveries ready for retry
  const pending = await opts.db
    .select()
    .from(emailDeliveries)
    .where(and(eq(emailDeliveries.status, 'failed')))
    .limit(limit);

  if (!pending.length) return { processed: 0, sent: 0, failed: 0 };

  let processed = 0;
  let sent = 0;
  let failed = 0;

  for (const d of pending) {
    // Get SMTP config
    const [smtpConfig] = await opts.db
      .select()
      .from(smtpSettings)
      .where(and(eq(smtpSettings.workspaceId, d.workspaceId), eq(smtpSettings.enabled, true)))
      .limit(1);

    if (!smtpConfig) {
      await opts.db
        .update(emailDeliveries)
        .set({ status: 'failed', lastError: 'SMTP not configured', updatedAt: now })
        .where(eq(emailDeliveries.id, d.id));
      processed += 1;
      failed += 1;
      continue;
    }

    const config: SmtpConfig = {
      host: smtpConfig.host,
      port: smtpConfig.port ?? 587,
      secure: smtpConfig.secure ?? false,
      username: smtpConfig.username ?? undefined,
      password: smtpConfig.password ?? undefined,
      fromAddress: smtpConfig.fromAddress,
      fromName: smtpConfig.fromName ?? undefined
    };

    const transporter = createTransporter(config);
    const newAttempts = (d.attempts ?? 0) + 1;

    try {
      await transporter.sendMail({
        from: config.fromName ? `"${config.fromName}" <${config.fromAddress}>` : config.fromAddress,
        to: d.toAddress,
        subject: d.subject,
        text: d.bodyText ?? '',
        html: d.bodyHtml ?? ''
      });

      await opts.db
        .update(emailDeliveries)
        .set({ status: 'sent', attempts: newAttempts, lastError: null, sentAt: now, updatedAt: now })
        .where(eq(emailDeliveries.id, d.id));

      sent += 1;
      incCounter('task_os_email_deliveries_total', { status: 'sent' }, 1);
    } catch (err: any) {
      const maxAttempts = 5;
      const errorMsg = err?.message ?? 'Unknown error';

      if (newAttempts >= maxAttempts) {
        await opts.db
          .update(emailDeliveries)
          .set({ status: 'failed', attempts: newAttempts, lastError: errorMsg, updatedAt: now })
          .where(eq(emailDeliveries.id, d.id));
        failed += 1;
      } else {
        const next = new Date(Date.now() + backoffMs(newAttempts));
        await opts.db
          .update(emailDeliveries)
          .set({ attempts: newAttempts, lastError: errorMsg, nextAttemptAt: next, updatedAt: now })
          .where(eq(emailDeliveries.id, d.id));
      }
      incCounter('task_os_email_deliveries_total', { status: 'failed' }, 1);
    }

    processed += 1;
  }

  return { processed, sent, failed };
}

/**
 * Send a verification code email using the system workspace SMTP settings.
 * System workspace ID: 00000000-0000-0000-0000-000000000000
 */
export const SYSTEM_WORKSPACE_ID = '00000000-0000-0000-0000-000000000000';

export async function ensureSystemWorkspace(db: any): Promise<string> {
  // Check if system workspace exists
  const [existing] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, SYSTEM_WORKSPACE_ID))
    .limit(1);

  if (existing) {
    return SYSTEM_WORKSPACE_ID;
  }

  // Create system workspace
  await db.insert(workspaces).values({
    id: SYSTEM_WORKSPACE_ID,
    name: 'System'
  });

  return SYSTEM_WORKSPACE_ID;
}

export async function sendVerificationCodeEmail(opts: {
  db: any;
  toEmail: string;
  code: string;
  expiresInMinutes: number;
}): Promise<{ ok: boolean; error?: string }> {
  // Get SMTP config from system workspace
  const [smtpConfig] = await opts.db
    .select()
    .from(smtpSettings)
    .where(and(eq(smtpSettings.workspaceId, SYSTEM_WORKSPACE_ID), eq(smtpSettings.enabled, true)))
    .limit(1);

  if (!smtpConfig) {
    return { ok: false, error: 'SMTP not configured for system workspace' };
  }

  const config: SmtpConfig = {
    host: smtpConfig.host,
    port: smtpConfig.port ?? 587,
    secure: smtpConfig.secure ?? false,
    username: smtpConfig.username ?? undefined,
    password: smtpConfig.password ? decrypt(smtpConfig.password) : undefined,
    fromAddress: smtpConfig.fromAddress,
    fromName: smtpConfig.fromName ?? 'Task OS'
  };

  const transporter = createTransporter(config);

  const emailData = {
    code: opts.code,
    expiresInMinutes: opts.expiresInMinutes
  };

  const html = verificationCodeEmailHtml(emailData);
  const text = verificationCodeEmailText(emailData);

  try {
    await transporter.sendMail({
      from: config.fromName ? `"${config.fromName}" <${config.fromAddress}>` : config.fromAddress,
      to: opts.toEmail,
      subject: '验证码 - Task OS',
      text,
      html
    });

    incCounter('task_os_verification_emails_total', { status: 'sent' }, 1);
    return { ok: true };
  } catch (err: any) {
    const errorMsg = err?.message ?? 'Unknown error';
    incCounter('task_os_verification_emails_total', { status: 'failed' }, 1);
    return { ok: false, error: errorMsg };
  }
}

/**
 * Get user info by email, return null if not found
 */
export async function getUserByEmail(opts: { db: any; email: string }): Promise<{
  id: string;
  email: string;
  displayName: string;
  passwordHash: string | null;
} | null> {
  const [user] = await opts.db
    .select()
    .from(users)
    .where(eq(users.email, opts.email))
    .limit(1);

  if (!user) {
    return null;
  }

  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    passwordHash: user.passwordHash ?? null
  };
}

/**
 * Send a generic email using the system workspace SMTP settings.
 */
export async function sendEmail(opts: {
  db: any;
  to: string;
  subject: string;
  html: string;
  text?: string;
}): Promise<{ ok: boolean; error?: string }> {
  // Get SMTP config from system workspace
  const [smtpConfig] = await opts.db
    .select()
    .from(smtpSettings)
    .where(and(eq(smtpSettings.workspaceId, SYSTEM_WORKSPACE_ID), eq(smtpSettings.enabled, true)))
    .limit(1);

  if (!smtpConfig) {
    return { ok: false, error: 'SMTP not configured for system workspace' };
  }

  const config: SmtpConfig = {
    host: smtpConfig.host,
    port: smtpConfig.port ?? 587,
    secure: smtpConfig.secure ?? false,
    username: smtpConfig.username ?? undefined,
    password: smtpConfig.password ? decrypt(smtpConfig.password) : undefined,
    fromAddress: smtpConfig.fromAddress,
    fromName: smtpConfig.fromName ?? 'Task OS'
  };

  const transporter = createTransporter(config);

  try {
    await transporter.sendMail({
      from: config.fromName ? `"${config.fromName}" <${config.fromAddress}>` : config.fromAddress,
      to: opts.to,
      subject: opts.subject,
      text: opts.text ?? '',
      html: opts.html
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

/**
 * Get the first workspace for a user (by creation date)
 */
export async function getFirstWorkspaceForUser(opts: { db: any; userId: string }): Promise<{
  id: string;
  name: string;
} | null> {
  const [membership] = await opts.db
    .select({ workspace: workspaces })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
    .where(eq(workspaceMembers.userId, opts.userId))
    .orderBy(workspaces.createdAt)
    .limit(1);

  if (!membership) {
    return null;
  }

  return {
    id: membership.workspace.id,
    name: membership.workspace.name
  };
}
