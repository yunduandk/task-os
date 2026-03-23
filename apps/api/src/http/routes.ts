import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { and, desc, eq, gte, gt, ilike, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import { randomUUID, createHmac } from 'node:crypto';
import { generateShortId } from '../lib/id.js';
import { encrypt, decrypt } from '../lib/crypto.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DateTime } from 'luxon';
import * as nodemailer from 'nodemailer';
import { hash, compare } from 'bcrypt';

import { requireActor, requireScope, requireWorkspaceRoleAtLeast, type Actor, sha256Hex } from './auth.js';
import { ApiError } from './errors.js';
import {
  approvals,
  auditEvents,
  changesets,
  lists,
  listMembers,
  outboxEvents,
  tasks,
  taskWatchers,
  taskComments,
  commentMentions,
  taskDependencies,
  taskInstanceOverrides,
  taskLinks,
  taskAttachments,
  timeBlocks,
  planningPreferences,
  unavailableTimes,
  focusSessions,
  habits,
  habitEntries,
  anniversaries,
  reminders,
  notifications,
  workspaceNotificationSettings,
  userNotificationSettings,
  deviceNotificationSettings,
  workspaceApprovalSettings,
  workspaceAuditSettings,
  workspaceAiSettings,
  workflows,
  workflowRuns,
  webhookSubscriptions,
  webhookDeliveries,
  smtpSettings,
  emailDeliveries,
  embeddings,
  pushDevices,
  pushDeliveries,
  agentRuns,
  users,
  workspaces,
  workspaceMembers,
  workspaceInvitations,
  authTokens,
  agentPrincipals,
  agents,
  agentTaskAssignments,
  emailVerificationCodes,
  type Operation
} from '../db/schema.js';
import { computeDiff } from '../domain/compute_diff.js';
import { decidePolicy } from '../domain/policy.js';
import { getNotificationRecipientUserId } from '../domain/notification_type_policy.js';
import { expandOccurrences } from '../domain/rrule.js';
import { defaultWorkspaceNotificationSettings } from '../domain/notification_settings.js';
import { defaultWorkspaceApprovalSettings } from '../domain/approval_settings.js';
import { notifyTaskAssigned, notifyTaskUnassigned } from '../domain/agent_webhook.js';
import { DEFAULT_EMBED_DIMS, DEFAULT_EMBED_MODEL, cosineSimilarity, fakeEmbed, hashTextSha256Hex } from '../domain/embeddings.js';
import { tickRemindersForWorkspace } from '../domain/reminders_tick.js';
import { dispatchPushForNotifications } from '../domain/push_dispatch.js';
import { createPushProviderFromEnv } from '../push/index.js';
import { incCounter } from '../obs/metrics.js';
import {
  sendVerificationCodeEmail,
  getUserByEmail,
  getFirstWorkspaceForUser,
  ensureSystemWorkspace,
  SYSTEM_WORKSPACE_ID
} from '../domain/email_dispatch.js';
import {
  createS3Client,
  loadS3ConfigFromEnv,
  makeWorkspaceAttachmentKey,
  parseS3Url,
  presignGetObject,
  presignPutObject
} from '../storage/s3.js';
import { snapshotMetrics } from '../obs/metrics.js';
import {
  AgentConfigInputSchema,
  readAgentWebhookUrlFromConfig
} from './routes/shared/agent-config.js';
import {
  emitNotificationCreatedOutbox,
  upsertNotificationByDedupeKey
} from './routes/shared/notifications.js';
import { registerSystemRoutes } from './routes/modules/system.js';

const ZERO_WIDTH_OR_BOM_RE = /[\u200B-\u200D\uFEFF]/g;
const ZERO_WIDTH_OR_BOM_DETECT_RE = /[\u200B-\u200D\uFEFF]/;
const TASK_BRIEF_AI_PRESETS: Record<string, { defaultBaseUrl: string; defaultModel: string }> = {
  deepseek: { defaultBaseUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat' },
  qwen: { defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', defaultModel: 'qwen-turbo' },
  kimi: { defaultBaseUrl: 'https://api.moonshot.cn/v1', defaultModel: 'kimi-latest' },
  glm: { defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4', defaultModel: 'glm-4-flash' },
  minimax: { defaultBaseUrl: 'https://api.minimax.chat/v1', defaultModel: 'abab6.5s-chat' },
  custom: { defaultBaseUrl: '', defaultModel: '' }
};

function normalizeCredentialText(value: string): string {
  return value.normalize('NFKC').replace(ZERO_WIDTH_OR_BOM_RE, '');
}

function buildPasswordCandidates(rawPassword: string): string[] {
  const normalized = normalizeCredentialText(rawPassword);
  const trimmed = normalized.trim();
  return [...new Set([rawPassword, normalized, trimmed])];
}

function getPasswordDiagnostics(rawPassword: string) {
  const normalized = normalizeCredentialText(rawPassword);
  return {
    passwordLength: rawPassword.length,
    normalizedLength: normalized.length,
    hasLeadingOrTrailingWhitespace: rawPassword !== rawPassword.trim(),
    hasInvisibleCharacters: ZERO_WIDTH_OR_BOM_DETECT_RE.test(rawPassword),
    changedByNormalization: normalized !== rawPassword
  };
}

function normalizeTaskBriefTitle(raw: string | null | undefined) {
  const cleaned = String(raw || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[“”"'`]/g, '')
    .replace(/[，。！？；：、,.!?;:]/g, '')
    .replace(/\s+/g, '')
    .trim();
  if (!cleaned) return null;
  return Array.from(cleaned).slice(0, 10).join('');
}

function normalizeBriefAiConfig(input: {
  provider?: string | null;
  model?: string | null;
  apiBaseUrl?: string | null;
}) {
  const provider = String(input.provider || 'deepseek').trim();
  let model = input.model?.trim() || null;
  let apiBaseUrl = input.apiBaseUrl?.trim() || null;
  const preset = TASK_BRIEF_AI_PRESETS[provider] ?? TASK_BRIEF_AI_PRESETS.deepseek;

  if (provider === 'kimi') {
    const lowerModel = String(model || '').toLowerCase();
    const lowerBaseUrl = String(apiBaseUrl || '').toLowerCase();
    if (lowerModel === 'kimi-for-coding' || !model) {
      model = preset.defaultModel;
    }
    if (lowerBaseUrl.includes('api.kimi.com/coding') || !apiBaseUrl) {
      apiBaseUrl = preset.defaultBaseUrl;
    }
  } else {
    if (!model && preset.defaultModel) model = preset.defaultModel;
    if (!apiBaseUrl && preset.defaultBaseUrl) apiBaseUrl = preset.defaultBaseUrl;
  }

  return { provider, model, apiBaseUrl };
}

async function callOpenAiCompatibleForTaskBrief(input: {
  baseUrl: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
}) {
  const resp = await fetch(`${input.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${input.apiKey}`
    },
    body: JSON.stringify({
      model: input.model,
      temperature: 0.1,
      max_tokens: 30,
      messages: [
        { role: 'system', content: input.systemPrompt },
        { role: 'user', content: input.userPrompt }
      ]
    }),
    signal: AbortSignal.timeout(30000)
  });
  if (!resp.ok) return null;
  const json: any = await resp.json().catch(() => null);
  const content = json?.choices?.[0]?.message?.content;
  if (typeof content === 'string' && content.trim()) return content.trim();
  if (Array.isArray(content)) {
    const merged = content
      .map((x: any) => (typeof x?.text === 'string' ? x.text : ''))
      .join('')
      .trim();
    if (merged) return merged;
  }
  return null;
}

async function generateTaskBriefTitle(db: any, workspaceId: string, task: { title?: string | null; description?: string | null }) {
  const fullText = [String(task.title || '').trim(), String(task.description || '').trim()].filter(Boolean).join('\n');
  if (!fullText) return null;

  const [aiCfg] = await db
    .select({
      provider: workspaceAiSettings.provider,
      model: workspaceAiSettings.model,
      apiBaseUrl: workspaceAiSettings.apiBaseUrl,
      encryptedApiKey: workspaceAiSettings.encryptedApiKey,
      enabled: workspaceAiSettings.enabled
    })
    .from(workspaceAiSettings)
    .where(eq(workspaceAiSettings.workspaceId, workspaceId))
    .limit(1);

  if (!aiCfg?.enabled || !aiCfg?.encryptedApiKey) return null;

  let apiKey = '';
  try {
    apiKey = decrypt(aiCfg.encryptedApiKey);
  } catch {
    return null;
  }

  const normalized = normalizeBriefAiConfig({
    provider: aiCfg.provider,
    model: aiCfg.model,
    apiBaseUrl: aiCfg.apiBaseUrl
  });
  if (!normalized.model || !normalized.apiBaseUrl) return null;

  const raw = await callOpenAiCompatibleForTaskBrief({
    baseUrl: normalized.apiBaseUrl,
    apiKey,
    model: normalized.model,
    systemPrompt: '你是任务列表简述助手。请把任务完整内容浓缩成一个中文短句，便于列表展示。只能输出结果本身，不超过10个字，不要标点，不要解释。',
    userPrompt: `请把这条任务浓缩为10个字以内的简述，只返回简述：\n\n${fullText}`
  });
  return normalizeTaskBriefTitle(raw);
}

const OperationSchema: z.ZodType<Operation> = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('list.create'),
    list: z.object({
      id: z.string().uuid().optional(),
      name: z.string().min(1),
      sortOrder: z.number().int().optional()
    })
  }),
  z.object({ type: z.literal('list.reorder'), listId: z.string().uuid(), sortOrder: z.number().int(), expectedVersion: z.number().int().optional() }),
  z.object({
    type: z.literal('list.update'),
    listId: z.string().uuid(),
    expectedVersion: z.number().int().optional(),
    patch: z.object({
      name: z.string().min(1).optional(),
      status: z.enum(['active', 'completed', 'archived', 'deferred', 'suspended']).optional(),
      deferredUntil: z.string().datetime().optional().nullable()
    })
  }),
  z.object({
    type: z.literal('list.access.set'),
    listId: z.string().uuid(),
    access: z.enum(['workspace', 'restricted'])
  }),
  z.object({
    type: z.literal('list.delete'),
    listId: z.string().uuid(),
    expectedVersion: z.number().int().optional()
  }),
  z.object({
    type: z.literal('list.member.add'),
    listId: z.string().uuid(),
    userId: z.string().uuid(),
    role: z.enum(['viewer', 'editor'])
  }),
  z.object({
    type: z.literal('list.member.update_role'),
    listId: z.string().uuid(),
    userId: z.string().uuid(),
    role: z.enum(['viewer', 'editor'])
  }),
  z.object({
    type: z.literal('list.member.remove'),
    listId: z.string().uuid(),
    userId: z.string().uuid()
  }),
  z.object({
    type: z.literal('workspace.member.add'),
    member: z.object({
      email: z.string().email(),
      displayName: z.string().min(1).optional(),
      feishuOpenId: z.string().min(1, 'Feishu open_id is required'),
      role: z.enum(['boss', 'employee'])
    })
  }),
  z.object({
    type: z.literal('workspace.member.update_role'),
    userId: z.string().uuid(),
    role: z.enum(['boss', 'employee'])
  }),
  z.object({
    type: z.literal('workspace.member.remove'),
    userId: z.string().uuid()
  }),
  // New workspace operations
  z.object({
    type: z.literal('workspace.create'),
    workspace: z.object({
      id: z.string().uuid().optional(),
      name: z.string().min(1)
    })
  }),
  z.object({
    type: z.literal('workspace.invite'),
    inviteeEmail: z.string().email(),
    inviteeFeishuOpenId: z.string().min(1, 'Feishu open_id is required'),
    role: z.enum(['boss', 'employee'])
  }),
  z.object({
    type: z.literal('workspace.invitation.accept'),
    invitationId: z.string().uuid()
  }),
  z.object({
    type: z.literal('workspace.invitation.decline'),
    invitationId: z.string().uuid()
  }),
  z.object({
    type: z.literal('workspace.leave'),
    workspaceId: z.string().uuid()
  }),
  z.object({
    type: z.literal('task.create'),
    task: z.object({
      id: z.string().uuid().optional(),
      listId: z.string().uuid().nullable().optional(),
      title: z.string().min(1),
      description: z.string().optional(),
      status: z.enum(['todo', 'doing', 'done', 'canceled', 'draft']).optional(),
      priority: z.number().int().optional(),
      assigneeUserId: z.string().uuid().or(z.literal('me')).nullable().optional(),
      tags: z.array(z.string()).optional(),
      sourceType: z.enum(['human', 'agent', 'integration', 'system']).optional(),
      sourceRef: z.string().optional(),
      rrule: z.string().nullable().optional(),
      rruleTzid: z.string().nullable().optional(),
      startAt: z.string().datetime().nullable().optional(),
      dueAt: z.string().datetime().nullable().optional(),
      estimatedMinutes: z.number().int().nullable().optional(),
      parentTaskId: z.string().uuid().nullable().optional(),
      notifyUserId: z.string().uuid().or(z.literal('me')).nullable().optional(),
      agentAssignment: z.object({
        agentId: z.string().uuid(),
        assignmentType: z.enum(['solo', 'collaborative'])
      }).optional()
    })
  }),
  z.object({
    type: z.literal('task.update'),
    taskId: z.string().uuid(),
    patch: z
      .object({
        listId: z.string().uuid().nullable().optional(),
        title: z.string().min(1).optional(),
        description: z.string().optional(),
        status: z.enum(['todo', 'doing', 'done', 'canceled', 'draft']).optional(),
        priority: z.number().int().optional(),
        tags: z.array(z.string()).optional(),
        startAt: z.string().datetime().nullable().optional(),
        dueAt: z.string().datetime().nullable().optional(),
        estimatedMinutes: z.number().int().nullable().optional(),
        parentTaskId: z.string().uuid().nullable().optional(),
        rrule: z.string().nullable().optional(),
        rruleTzid: z.string().nullable().optional(),
        notifyUserId: z.string().uuid().or(z.literal('me')).nullable().optional(),
        assigneeAgentId: z.string().uuid().nullable().optional()
      })
      .refine((v) => Object.keys(v).length > 0, 'patch must not be empty'),
    expectedVersion: z.number().int().optional()
  }),
  z.object({
    type: z.literal('task.assign'),
    taskId: z.string().uuid(),
    userId: z.string().uuid().nullable(),
    expectedVersion: z.number().int().optional()
  }),
  z.object({
    type: z.literal('task.watcher.add'),
    taskId: z.string().uuid(),
    userId: z.string().uuid()
  }),
  z.object({
    type: z.literal('task.watcher.remove'),
    taskId: z.string().uuid(),
    userId: z.string().uuid()
  }),
  z.object({
    type: z.literal('task.comment.add'),
    taskId: z.string().uuid(),
    body: z.string().min(1).max(10_000)
  }),
  z.object({
    type: z.literal('task.comment.remove'),
    commentId: z.string().uuid()
  }),
  z.object({
    type: z.literal('task.dependency.add'),
    blockerTaskId: z.string().uuid(),
    blockedTaskId: z.string().uuid()
  }),
  z.object({
    type: z.literal('task.dependency.remove'),
    blockerTaskId: z.string().uuid(),
    blockedTaskId: z.string().uuid()
  }),
  z.object({
    type: z.literal('task.recurrence.modify_future'),
    taskId: z.string().uuid(),
    fromOccurrenceAt: z.string().datetime(),
    patch: z
      .object({
        listId: z.string().uuid().nullable().optional(),
        title: z.string().min(1).optional(),
        description: z.string().optional(),
        priority: z.number().int().optional(),
        tags: z.array(z.string()).optional(),
        startAt: z.string().datetime().nullable().optional(),
        dueAt: z.string().datetime().nullable().optional(),
        estimatedMinutes: z.number().int().nullable().optional(),
        parentTaskId: z.string().uuid().nullable().optional(),
        rrule: z.string().nullable().optional(),
        rruleTzid: z.string().nullable().optional()
      })
      .refine((v) => Object.keys(v).length > 0, 'patch must not be empty'),
    expectedVersion: z.number().int().optional()
  }),
  z.object({ type: z.literal('task.soft_delete'), taskId: z.string().uuid(), expectedVersion: z.number().int().optional() }),
  z.object({ type: z.literal('task.restore'), taskId: z.string().uuid(), expectedVersion: z.number().int().optional() }),
  z.object({ type: z.literal('task.hard_delete'), taskId: z.string().uuid(), expectedVersion: z.number().int().optional() }),
  z.object({
    type: z.literal('focus_session.start'),
    session: z.object({
      id: z.string().uuid().optional(),
      taskId: z.string().uuid().nullable().optional(),
      kind: z.enum(['pomodoro', 'break', 'custom']).optional(),
      title: z.string().optional(),
      plannedSeconds: z.number().int().min(60).max(24 * 60 * 60).optional(),
      startedAt: z.string().datetime().optional()
    })
  }),
  z.object({
    type: z.literal('focus_session.finish'),
    sessionId: z.string().uuid(),
    endedAt: z.string().datetime().optional(),
    expectedVersion: z.number().int().optional()
  }),
  z.object({
    type: z.literal('focus_session.cancel'),
    sessionId: z.string().uuid(),
    endedAt: z.string().datetime().optional(),
    expectedVersion: z.number().int().optional()
  }),
  z.object({
    type: z.literal('habit.create'),
    habit: z.object({
      id: z.string().uuid().optional(),
      title: z.string().min(1),
      notes: z.string().optional(),
      rrule: z.string().nullable().optional(),
      rruleTzid: z.string().nullable().optional(),
      targetPerDay: z.number().int().min(1).max(1_000).optional(),
      unit: z.string().min(1).max(50).optional()
    })
  }),
  z.object({
    type: z.literal('habit.update'),
    habitId: z.string().uuid(),
    patch: z
      .object({
        title: z.string().min(1).optional(),
        notes: z.string().optional(),
        rrule: z.string().nullable().optional(),
        rruleTzid: z.string().nullable().optional(),
        targetPerDay: z.number().int().min(1).max(1_000).optional(),
        unit: z.string().min(1).max(50).optional()
      })
      .refine((v) => Object.keys(v).length > 0, 'patch must not be empty'),
    expectedVersion: z.number().int().optional()
  }),
  z.object({ type: z.literal('habit.archive'), habitId: z.string().uuid(), expectedVersion: z.number().int().optional() }),
  z.object({ type: z.literal('habit.restore'), habitId: z.string().uuid(), expectedVersion: z.number().int().optional() }),
  z.object({
    type: z.literal('habit.entry.set'),
    habitId: z.string().uuid(),
    day: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/),
    count: z.number().int().min(0).max(1_000),
    status: z.enum(['active', 'skipped']).optional()
  }),
  z.object({
    type: z.literal('anniversary.create'),
    anniversary: z.object({
      id: z.string().uuid().optional(),
      title: z.string().min(1),
      date: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/),
      tzid: z.string().nullable().optional(),
      isYearly: z.boolean().optional(),
      notes: z.string().optional()
    })
  }),
  z.object({
    type: z.literal('anniversary.update'),
    anniversaryId: z.string().uuid(),
    patch: z
      .object({
        title: z.string().min(1).optional(),
        date: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/).optional(),
        tzid: z.string().nullable().optional(),
        isYearly: z.boolean().optional(),
        notes: z.string().optional()
      })
      .refine((v) => Object.keys(v).length > 0, 'patch must not be empty'),
    expectedVersion: z.number().int().optional()
  }),
  z.object({ type: z.literal('anniversary.soft_delete'), anniversaryId: z.string().uuid(), expectedVersion: z.number().int().optional() }),
  z.object({ type: z.literal('anniversary.restore'), anniversaryId: z.string().uuid(), expectedVersion: z.number().int().optional() }),
  z.object({
    type: z.literal('task.link.add'),
    taskId: z.string().uuid(),
    link: z.object({ url: z.string().min(1), title: z.string().optional() })
  }),
  z.object({ type: z.literal('task.link.remove'), linkId: z.string().uuid() }),
  z.object({
    type: z.literal('task.attachment.add'),
    taskId: z.string().uuid(),
    attachment: z.object({
      url: z.string().min(1),
      title: z.string().optional(),
      contentType: z.string().optional(),
      bytes: z.number().int().nonnegative().optional()
    })
  }),
  z.object({ type: z.literal('task.attachment.remove'), attachmentId: z.string().uuid() }),
  z.object({
    type: z.literal('task.instance.set_status'),
    taskId: z.string().uuid(),
    occurrenceAt: z.string().datetime(),
    status: z.enum(['todo', 'done', 'skipped'])
  }),
  z.object({
    type: z.literal('task.instance.override'),
    taskId: z.string().uuid(),
    occurrenceAt: z.string().datetime(),
    patch: z
      .object({
        title: z.string().min(1).optional(),
        description: z.string().optional()
      })
      .refine((v) => Object.keys(v).length > 0, 'patch must not be empty')
  }),
  z.object({
    type: z.literal('timeblock.create'),
    timeblock: z
      .object({
        id: z.string().uuid().optional(),
        taskId: z.string().uuid().nullable().optional(),
        title: z.string().optional(),
        startAt: z.string().datetime(),
        endAt: z.string().datetime()
      })
      .refine((v) => new Date(v.endAt).getTime() > new Date(v.startAt).getTime(), 'endAt must be after startAt')
  }),
  z.object({
    type: z.literal('timeblock.update'),
    timeblockId: z.string().uuid(),
    patch: z
      .object({
        taskId: z.string().uuid().nullable().optional(),
        title: z.string().min(1).optional(),
        startAt: z.string().datetime().optional(),
        endAt: z.string().datetime().optional()
      })
      .refine((v) => Object.keys(v).length > 0, 'patch must not be empty'),
    expectedVersion: z.number().int().optional()
  }),
  z.object({
    type: z.literal('timeblock.move'),
    timeblockId: z.string().uuid(),
    startAt: z.string().datetime(),
    endAt: z.string().datetime(),
    expectedVersion: z.number().int().optional()
  }).refine((v) => new Date(v.endAt).getTime() > new Date(v.startAt).getTime(), 'endAt must be after startAt'),
  z.object({
    type: z.literal('timeblock.delete'),
    timeblockId: z.string().uuid(),
    expectedVersion: z.number().int().optional()
  }),
  // Planning preferences
  z.object({
    type: z.literal('planning_preference.create'),
    preference: z.object({
      id: z.string().uuid().optional(),
      name: z.string().min(1),
      isDefault: z.boolean().optional(),
      workStart: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      workEnd: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      workDays: z.array(z.enum(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'])).optional(),
      defaultTaskMinutes: z.number().int().min(5).max(480).optional(),
      maxTasksPerDay: z.number().int().min(1).max(100).optional()
    })
  }),
  z.object({
    type: z.literal('planning_preference.update'),
    preferenceId: z.string().uuid(),
    patch: z.object({
      name: z.string().min(1).optional(),
      isDefault: z.boolean().optional(),
      workStart: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      workEnd: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      workDays: z.array(z.enum(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'])).optional(),
      defaultTaskMinutes: z.number().int().min(5).max(480).optional(),
      maxTasksPerDay: z.number().int().min(1).max(100).optional()
    }).refine((v) => Object.keys(v).length > 0, 'patch must not be empty'),
    expectedVersion: z.number().int().optional()
  }),
  z.object({
    type: z.literal('planning_preference.delete'),
    preferenceId: z.string().uuid()
  }),
  // Unavailable times
  z.object({
    type: z.literal('unavailable_time.create'),
    unavailable: z.object({
      id: z.string().uuid().optional(),
      title: z.string().min(1),
      rrule: z.string().nullable().optional(),
      rruleTzid: z.string().nullable().optional(),
      startTime: z.string().regex(/^\d{2}:\d{2}$/),
      endTime: z.string().regex(/^\d{2}:\d{2}$/),
      validFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      validUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional()
    })
  }),
  z.object({
    type: z.literal('unavailable_time.update'),
    unavailableId: z.string().uuid(),
    patch: z.object({
      title: z.string().min(1).optional(),
      rrule: z.string().nullable().optional(),
      rruleTzid: z.string().nullable().optional(),
      startTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      endTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      validFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      validUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional()
    }).refine((v) => Object.keys(v).length > 0, 'patch must not be empty'),
    expectedVersion: z.number().int().optional()
  }),
  z.object({
    type: z.literal('unavailable_time.delete'),
    unavailableId: z.string().uuid()
  }),
  z.object({
    type: z.literal('reminder.create'),
    taskId: z.string().uuid(),
    kind: z.enum(['absolute', 'relative_due']),
    remindAt: z.string().datetime().optional(),
    offsetMinutes: z.number().int().optional(),
    tzid: z.string().optional()
  }),
  z.object({ type: z.literal('reminder.cancel'), reminderId: z.string().uuid() }),
  z.object({ type: z.literal('reminder.retry'), reminderId: z.string().uuid() }),
  z.object({
    type: z.literal('notification_settings.update'),
    patch: z
      .object({
        remindersEnabled: z.boolean().optional(),
        approvalsEnabled: z.boolean().optional(),
        agentFailuresEnabled: z.boolean().optional(),
        syncFailuresEnabled: z.boolean().optional(),
        dndEnabled: z.boolean().optional(),
        dndStartMin: z.number().int().min(0).max(1439).nullable().optional(),
        dndEndMin: z.number().int().min(0).max(1439).nullable().optional(),
        tzid: z.string().min(1).nullable().optional()
      })
      .refine((v) => Object.keys(v).length > 0, 'patch must not be empty')
  }),
  z.object({
    type: z.literal('user_notification_settings.update'),
    patch: z
      .object({
        defaultReminderOffsetMinutes: z.number().int().min(0).max(60 * 24 * 30).nullable().optional(),
        emailEnabled: z.boolean().optional(),
        pushEnabled: z.boolean().optional(),
        dndEnabled: z.boolean().optional(),
        dndStartMin: z.number().int().min(0).max(1439).nullable().optional(),
        dndEndMin: z.number().int().min(0).max(1439).nullable().optional(),
        tzid: z.string().min(1).nullable().optional()
      })
      .refine((v) => Object.keys(v).length > 0, 'patch must not be empty')
  }),
  z.object({
    type: z.literal('device_notification_settings.update'),
    deviceId: z.string().uuid(),
    patch: z
      .object({
        pushEnabled: z.boolean().optional(),
        dndOverride: z.boolean().optional()
      })
      .refine((v) => Object.keys(v).length > 0, 'patch must not be empty')
  }),
  z.object({
    type: z.literal('approval_settings.update'),
    patch: z
      .object({
        approverRoles: z.array(z.enum(['boss', 'employee'])).optional(),
        approverUserIds: z.array(z.string().uuid()).optional(),
        allowSelfApprove: z.boolean().optional(),
        defaultTtlMinutes: z.number().int().min(1).max(60 * 24 * 365).nullable().optional(),
        defaultSlaMinutes: z.number().int().min(1).max(60 * 24 * 365).nullable().optional(),
        escalateAfterMinutes: z.number().int().min(1).max(60 * 24 * 365).nullable().optional()
      })
      .refine((v) => Object.keys(v).length > 0, 'patch must not be empty')
  }),
  z.object({
    type: z.literal('workflow.create'),
    workflow: z.object({
      id: z.string().uuid().optional(),
      name: z.string().min(1),
      enabled: z.boolean().optional(),
      trigger: z.any(),
      actions: z.any(),
      maxRunsPerHour: z.number().int().min(1).max(10_000).optional()
    })
  }),
  z.object({
    type: z.literal('workflow.update'),
    workflowId: z.string().uuid(),
    patch: z
      .object({
        name: z.string().min(1).optional(),
        enabled: z.boolean().optional(),
        trigger: z.any().optional(),
        actions: z.any().optional(),
        maxRunsPerHour: z.number().int().min(1).max(10_000).optional()
      })
      .refine((v) => Object.keys(v).length > 0, 'patch must not be empty')
  }),
  z.object({ type: z.literal('workflow.delete'), workflowId: z.string().uuid() }),
  z.object({
    type: z.literal('webhook.subscription.create'),
    subscription: z.object({
      id: z.string().uuid().optional(),
      name: z.string().min(1),
      url: z.string().url(),
      secret: z.string().min(8),
      eventTypes: z.array(z.string().min(1)).optional().default([]),
      enabled: z.boolean().optional()
    })
  }),
  z.object({
    type: z.literal('webhook.subscription.update'),
    subscriptionId: z.string().uuid(),
    patch: z
      .object({
        name: z.string().min(1).optional(),
        url: z.string().url().optional(),
        secret: z.string().min(8).optional(),
        eventTypes: z.array(z.string().min(1)).optional(),
        enabled: z.boolean().optional()
      })
      .refine((v) => Object.keys(v).length > 0, 'patch must not be empty')
  }),
  z.object({ type: z.literal('webhook.subscription.delete'), subscriptionId: z.string().uuid() }),
  z.object({ type: z.literal('notification.ack'), notificationId: z.string().uuid() })
]);

const ProposeBody = z.object({
  idempotency_key: z.string().min(1),
  agent_run_id: z.string().uuid().optional(),
  dry_run: z.boolean().optional().default(false),
  operations: z.array(OperationSchema).min(1)
});

const ApplyBody = z.object({
  idempotency_key: z.string().min(1).optional()
});

const SyncFeedQuery = z.object({
  cursor: z.coerce.number().int().optional().default(0),
  limit: z.coerce.number().int().min(1).max(1000).optional().default(200),
  types: z.string().optional()
});

const SyncPushBody = z
  .object({
    auto_apply: z.boolean().optional().default(true),
    entries: z
      .array(
        z.object({
          idempotency_key: z.string().min(1),
          agent_run_id: z.string().uuid().optional(),
          dry_run: z.boolean().optional().default(false),
          operations: z.array(OperationSchema).min(1)
        })
      )
      .min(1)
      .max(200)
  })
  .refine(
    (v) => {
      const keys = v.entries.map((e) => e.idempotency_key);
      return new Set(keys).size === keys.length;
    },
    { message: 'entries.idempotency_key must be unique' }
  );

const PlanTodayBody = z.object({
  idempotency_key: z.string().min(1),
  dry_run: z.boolean().optional().default(false),
  // Local date in the provided tzid (YYYY-MM-DD).
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  tzid: z.string().min(1).optional().default('UTC'),
  work_start: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .optional()
    .default('09:00'),
  work_end: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .optional()
    .default('17:00'),
  default_task_minutes: z.coerce.number().int().min(5).max(480).optional().default(30),
  max_tasks: z.coerce.number().int().min(1).max(50).optional().default(20),
  skip_already_timeblocked: z.boolean().optional().default(true),
  include_overdue: z.boolean().optional().default(true),
  include_today: z.boolean().optional().default(true)
});

const PlanWeekBody = z.object({
  idempotency_key: z.string().min(1),
  dry_run: z.boolean().optional().default(false),
  // Local date in the provided tzid (YYYY-MM-DD). This is the first day of the planning range.
  // UI convention is to pass the local Monday of the target week.
  week_start: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  tzid: z.string().min(1).optional().default('UTC'),
  // How many days to plan from week_start (1..7). Default: work week (Mon-Fri).
  days: z.coerce.number().int().min(1).max(7).optional().default(5),
  work_start: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .optional()
    .default('09:00'),
  work_end: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .optional()
    .default('17:00'),
  default_task_minutes: z.coerce.number().int().min(5).max(480).optional().default(30),
  max_tasks: z.coerce.number().int().min(1).max(200).optional().default(60),
  skip_already_timeblocked: z.boolean().optional().default(true),
  // Include tasks whose due_at is before the planning start.
  include_overdue: z.boolean().optional().default(true),
  // Include tasks whose due_at is within [planning_start, planning_end].
  include_within_range: z.boolean().optional().default(true),
  // Optional list filter (MVP: only tasks that have due_at are considered).
  list_id: z.string().uuid().optional(),
  // Avoid scheduling into past local days/times (useful when planning the current week mid-week).
  start_from_today: z.boolean().optional().default(true),
  clamp_start_to_now: z.boolean().optional().default(true)
});

const ApproveRejectBody = z.object({
  reason: z.string().optional().default('')
});

function unfoldIcsLines(input: string) {
  // RFC5545 line folding: CRLF + (SP|TAB) indicates a continuation line.
  const raw = input.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
  const out: string[] = [];
  for (const line of raw) {
    if (!line) continue;
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length > 0) {
      out[out.length - 1] += line.slice(1);
    } else {
      out.push(line);
    }
  }
  return out;
}

function icsUnescapeText(input: string) {
  // Reverse of icsEscapeText (best-effort).
  return input
    .replaceAll('\\n', '\n')
    .replaceAll('\\N', '\n')
    .replaceAll('\\,', ',')
    .replaceAll('\\;', ';')
    .replaceAll('\\\\', '\\');
}

function parseIcsDateToIsoUtc(opts: { value: string; tzid?: string | null }) {
  const v = opts.value.trim();
  if (!v) return null;

  // DATE-TIME with Z suffix.
  if (/^\d{8}T\d{6}Z$/i.test(v)) {
    const dt = DateTime.fromFormat(v.toUpperCase(), "yyyyLLdd'T'HHmmss'Z'", { zone: 'utc' });
    return dt.isValid ? dt.toUTC().toISO() : null;
  }

  // DATE-TIME without Z, possibly with TZID param.
  if (/^\d{8}T\d{6}$/i.test(v)) {
    const zone = opts.tzid ?? 'utc';
    const dt = DateTime.fromFormat(v.toUpperCase(), "yyyyLLdd'T'HHmmss", { zone });
    return dt.isValid ? dt.toUTC().toISO() : null;
  }

  // DATE (floating): treat as midnight UTC.
  if (/^\d{8}$/i.test(v)) {
    const dt = DateTime.fromFormat(v, 'yyyyLLdd', { zone: 'utc' }).startOf('day');
    return dt.isValid ? dt.toUTC().toISO() : null;
  }

  // Fallback: attempt ISO parse.
  const iso = DateTime.fromISO(v, { zone: 'utc' });
  return iso.isValid ? iso.toUTC().toISO() : null;
}

type ParsedVtodo = {
  uid: string;
  summary: string;
  description?: string;
  status?: string;
  dtstart?: { value: string; tzid?: string | null };
  due?: { value: string; tzid?: string | null };
  rrule?: string;
  categories?: string[];
  priority?: number;
  rruleTzid?: string | null;
};

function parseVtodosFromIcs(input: string): ParsedVtodo[] {
  const lines = unfoldIcsLines(input);
  const todos: ParsedVtodo[] = [];

  let cur: any = null;
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper === 'BEGIN:VTODO') {
      cur = {};
      continue;
    }
    if (upper === 'END:VTODO') {
      if (cur && typeof cur.uid === 'string' && typeof cur.summary === 'string') {
        todos.push(cur as ParsedVtodo);
      }
      cur = null;
      continue;
    }
    if (!cur) continue;

    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const left = line.slice(0, idx);
    const value = line.slice(idx + 1);

    const [nameRaw, ...paramParts] = left.split(';');
    const name = (nameRaw ?? '').toUpperCase().trim();
    const params: Record<string, string> = {};
    for (const pp of paramParts) {
      const [k, v] = pp.split('=');
      if (!k || !v) continue;
      params[k.toUpperCase().trim()] = v.trim();
    }

    if (name === 'UID') cur.uid = String(value).trim();
    else if (name === 'SUMMARY') cur.summary = icsUnescapeText(String(value));
    else if (name === 'DESCRIPTION') cur.description = icsUnescapeText(String(value));
    else if (name === 'STATUS') cur.status = String(value).trim();
    else if (name === 'DTSTART') cur.dtstart = { value: String(value).trim(), tzid: params['TZID'] ?? null };
    else if (name === 'DUE') cur.due = { value: String(value).trim(), tzid: params['TZID'] ?? null };
    else if (name === 'RRULE') cur.rrule = String(value).trim();
    else if (name === 'CATEGORIES') {
      cur.categories = String(value)
        .split(',')
        .map((s) => icsUnescapeText(s.trim()))
        .filter(Boolean);
    } else if (name === 'PRIORITY') {
      const n = Number.parseInt(String(value).trim(), 10);
      if (Number.isFinite(n)) cur.priority = n;
    } else if (name === 'X-TASKOS-RRULE-TZID') {
      cur.rruleTzid = icsUnescapeText(String(value).trim());
    }
  }

  return todos;
}

function asStringOrNull(v: any) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s : null;
}

function asIsoOrNull(v: any) {
  const s = asStringOrNull(v);
  if (!s) return null;
  const dt = DateTime.fromISO(s, { zone: 'utc' });
  return dt.isValid ? dt.toUTC().toISO() : null;
}

function nowIso() {
  return new Date().toISOString();
}

async function requireWorkspaceOwner(db: any, actor: Actor) {
  // Keep the old helper for call sites, but delegate to the RBAC utility.
  if (actor.actorType !== 'human') throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can perform this operation' });
  requireWorkspaceRoleAtLeast(actor, 'boss');
}

function actorIsAdminOrOwner(actor: Actor) {
  const role = (actor as any).role ?? null;
  return role === 'boss';
}

async function getListRowOrThrow(tx: any, workspaceId: string, listId: string) {
  const [row] = await tx
    .select()
    .from(lists)
    .where(and(eq(lists.workspaceId, workspaceId), eq(lists.id, listId)))
    .limit(1);
  if (!row) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'List not found' });
  return row;
}

async function requireListExistsInWorkspace(tx: any, actor: Actor, listId: string | null) {
  if (!listId) return;
  await getListRowOrThrow(tx, actor.workspaceId, listId);
}

async function getTaskRowOrThrow(tx: any, workspaceId: string, taskId: string) {
  const [row] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.id, taskId)))
    .limit(1);
  if (!row) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Task not found' });
  return row;
}

async function requireListAdmin(tx: any, actor: Actor, listId: string) {
  if (actor.actorType !== 'human' && actor.actorType !== 'integration') return;
  if ((actor as any).role === 'boss') return;
  const access = await listAccessForActor(tx, actor, listId);
  if (access !== 'editor') {
    throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'List admin required' });
  }
}

// List access model (P3 MVP):
// - list.access='workspace': all workspace members can read; non-guests can write.
// - list.access='restricted': only explicit list_members can read/write, except workspace admin/owner who always can.
async function listAccessForActor(tx: any, actor: Actor, listId: string | null): Promise<'none' | 'viewer' | 'editor'> {
  if (!listId) {
    // Workspace-level tasks (no list) are visible to all members; guests are viewer-only.
    if (actor.actorType === 'human' || actor.actorType === 'integration') {
      return (actor as any).role === 'employee' ? 'viewer' : 'editor';
    }
    return 'editor';
  }

  if (actor.actorType === 'agent' || actor.actorType === 'system') return 'editor';

  const role = (actor as any).role ?? null;
  if (role === 'boss') return 'editor';

  const list = await getListRowOrThrow(tx, actor.workspaceId, listId);
  const [explicitMember] = await tx
    .select()
    .from(listMembers)
    .where(and(eq(listMembers.workspaceId, actor.workspaceId), eq(listMembers.listId, listId), eq(listMembers.userId, actor.actorId)))
    .limit(1);

  if (explicitMember) {
    return String(explicitMember.role) === 'editor' ? 'editor' : 'viewer';
  }

  if (String(list.access ?? 'workspace') === 'workspace') return role === 'employee' ? 'viewer' : 'editor';
  return 'none';
}

async function requireListAccess(tx: any, actor: Actor, listId: string | null, kind: 'read' | 'write') {
  const access = await listAccessForActor(tx, actor, listId);
  if (access === 'none') throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'List not found' });
  if (kind === 'write' && access !== 'editor') throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'No write access to list' });
}

async function requireTaskAccess(tx: any, actor: Actor, taskId: string, kind: 'read' | 'write') {
  const task = await getTaskRowOrThrow(tx, actor.workspaceId, taskId);
  await requireListAccess(tx, actor, (task as any).listId ?? null, kind);
  return task;
}

async function requireTaskUpdateAccess(
  tx: any,
  actor: Actor,
  taskId: string,
  patch: Record<string, unknown> | null | undefined
) {
  const task = await getTaskRowOrThrow(tx, actor.workspaceId, taskId);
  const kind = taskUpdateAccessKind(patch);
  const hasListIdPatch = !!patch && Object.prototype.hasOwnProperty.call(patch as any, 'listId');
  const isCreatorWrite =
    kind === 'write' &&
    actor.actorType === 'human' &&
    String((task as any).createdBy ?? '') === String(actor.actorId ?? '') &&
    !hasListIdPatch;

  if (!isCreatorWrite) {
    await requireListAccess(tx, actor, (task as any).listId ?? null, kind);
  }

  return task;
}

function isTaskCompleteOnlyPatch(patch: Record<string, unknown> | null | undefined) {
  if (!patch || typeof patch !== 'object') return false;
  const keys = Object.keys(patch);
  return keys.length === 1 && keys[0] === 'status' && patch.status === 'done';
}

function isTaskScheduleOnlyPatch(patch: Record<string, unknown> | null | undefined) {
  if (!patch || typeof patch !== 'object') return false;
  const keys = Object.keys(patch);
  return keys.length > 0 && keys.every((key) => key === 'dueAt' || key === 'startAt');
}

function taskUpdateAccessKind(patch: Record<string, unknown> | null | undefined): 'read' | 'write' {
  if (isTaskCompleteOnlyPatch(patch) || isTaskScheduleOnlyPatch(patch)) return 'read';
  return 'write';
}

async function authorizeOperationsForActor(tx: any, actor: Actor, operations: Operation[]) {
  if (actor.actorType === 'agent' || actor.actorType === 'system') return;
  if (operations.length === 0) return;

  // Intra-ChangeSet references: allow ops to refer to resources created earlier in the same operations list.
  const createdTasksById = new Map<string, { listId: string | null }>();
  const createdTimeBlocksById = new Map<string, { taskId: string | null }>();
  for (const op of operations) {
    if (op.type === 'task.create') {
      const id = (op.task as any)?.id;
      if (id && typeof id === 'string') {
        createdTasksById.set(id, { listId: (op.task as any)?.listId ?? null });
      }
    }
    if (op.type === 'timeblock.create') {
      const id = (op.timeblock as any)?.id;
      if (id && typeof id === 'string') {
        createdTimeBlocksById.set(id, { taskId: (op.timeblock as any)?.taskId ?? null });
      }
    }
  }

  const requireTaskAccessCompat = async (taskId: string, kind: 'read' | 'write') => {
    const created = createdTasksById.get(taskId);
    if (created) {
      await requireListAccess(tx, actor, created.listId ?? null, kind);
      return { id: taskId, listId: created.listId ?? null } as any;
    }
    return await requireTaskAccess(tx, actor, taskId, kind);
  };

  for (const op of operations) {
    if (op.type === 'list.create') continue;

    if (op.type === 'approval_settings.update' || op.type === 'workflow.create' || op.type === 'workflow.update' || op.type === 'workflow.delete' || op.type === 'webhook.subscription.create' || op.type === 'webhook.subscription.update' || op.type === 'webhook.subscription.delete') {
      if (actor.actorType !== 'human') {
        throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can manage workspace automation settings (MVP)' });
      }
      requireWorkspaceRoleAtLeast(actor, 'boss');
      continue;
    }

    if (op.type === 'list.reorder' || op.type === 'list.access.set' || op.type === 'list.delete') {
      await requireListAccess(tx, actor, op.listId, 'write');
      continue;
    }

    if (op.type === 'list.member.add' || op.type === 'list.member.update_role' || op.type === 'list.member.remove') {
      // Admin/owner gates are enforced in policy/apply; here we mainly ensure the list is visible to the actor.
      await requireListAccess(tx, actor, op.listId, 'read');
      continue;
    }

    if (op.type === 'task.create') {
      await requireListExistsInWorkspace(tx, actor, op.task.listId ?? null);
      continue;
    }

    if (op.type === 'task.update') {
      const before = await requireTaskUpdateAccess(tx, actor, op.taskId, op.patch as Record<string, unknown>);
      if (Object.prototype.hasOwnProperty.call(op.patch as any, 'listId')) {
        const nextListId = (op.patch as any).listId ?? null;
        await requireListAccess(tx, actor, (before as any).listId ?? null, 'write');
        await requireListAccess(tx, actor, nextListId, 'write');
      }
      continue;
    }

    if (op.type === 'task.assign' || op.type === 'task.watcher.add' || op.type === 'task.watcher.remove' || op.type === 'task.comment.add') {
      await requireTaskAccessCompat(op.taskId, 'write');
      continue;
    }

    if (op.type === 'task.comment.remove') {
      const [c] = await tx
        .select()
        .from(taskComments)
        .where(and(eq(taskComments.workspaceId, actor.workspaceId), eq(taskComments.id, op.commentId)))
        .limit(1);
      if (!c) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Comment not found' });
      await requireTaskAccessCompat((c as any).taskId, 'write');
      continue;
    }

    if (op.type === 'task.dependency.add' || op.type === 'task.dependency.remove') {
      await requireTaskAccessCompat(op.blockerTaskId, 'write');
      await requireTaskAccessCompat(op.blockedTaskId, 'write');
      continue;
    }

    if (
      op.type === 'task.soft_delete' ||
      op.type === 'task.restore' ||
      op.type === 'task.hard_delete' ||
      op.type === 'task.link.add' ||
      op.type === 'task.link.remove' ||
      op.type === 'task.attachment.add' ||
      op.type === 'task.attachment.remove' ||
      op.type === 'task.instance.set_status' ||
      op.type === 'task.instance.override' ||
      op.type === 'task.recurrence.modify_future'
    ) {
      const taskId = 'taskId' in op ? (op as any).taskId : null;
      if (taskId) await requireTaskAccessCompat(taskId, 'write');
      continue;
    }

    if (op.type === 'focus_session.start') {
      if (op.session.taskId) await requireTaskAccessCompat(op.session.taskId, 'read');
      continue;
    }

    if (op.type === 'focus_session.finish' || op.type === 'focus_session.cancel') {
      const [s] = await tx
        .select({ id: focusSessions.id, userId: focusSessions.userId })
        .from(focusSessions)
        .where(and(eq(focusSessions.workspaceId, actor.workspaceId), eq(focusSessions.id, op.sessionId)))
        .limit(1);
      if (!s) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Focus session not found' });
      if ((actor.actorType === 'human' || actor.actorType === 'integration') && !actorIsAdminOrOwner(actor)) {
        if (!s.userId || s.userId !== actor.actorId) {
          throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Focus session is not accessible' });
        }
      }
      continue;
    }

    if (op.type === 'habit.create') continue;
    if (op.type === 'habit.update' || op.type === 'habit.archive' || op.type === 'habit.restore' || op.type === 'habit.entry.set') {
      // Habits are workspace-scoped (MVP).
      continue;
    }

    if (op.type === 'anniversary.create') continue;
    if (op.type === 'anniversary.update' || op.type === 'anniversary.soft_delete' || op.type === 'anniversary.restore') {
      // Anniversaries are workspace-scoped (MVP).
      continue;
    }

    if (op.type === 'timeblock.create') {
      if (op.timeblock.taskId) await requireTaskAccessCompat(op.timeblock.taskId, 'read');
      continue;
    }

    if (op.type === 'timeblock.update' || op.type === 'timeblock.move' || op.type === 'timeblock.delete') {
      const created = createdTimeBlocksById.get(op.timeblockId);
      if (created) {
        if (created.taskId) await requireTaskAccessCompat(created.taskId, 'read');
        continue;
      }
      const [tb] = await tx
        .select()
        .from(timeBlocks)
        .where(and(eq(timeBlocks.workspaceId, actor.workspaceId), eq(timeBlocks.id, op.timeblockId)))
      .limit(1);
      if (!tb) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'TimeBlock not found' });
      if ((tb as any).taskId) await requireTaskAccessCompat((tb as any).taskId, 'read');
      continue;
    }
  }
}

async function canActorSeeOutboxEvent(db: any, actor: Actor, row: any): Promise<boolean> {
  if (actor.actorType === 'agent' || actor.actorType === 'system') return true;
  if ((actor.actorType === 'human' || actor.actorType === 'integration') && actorIsAdminOrOwner(actor)) return true;

  const aggType = String(row?.aggregateType ?? '');
  const eventType = String(row?.eventType ?? '');
  const payload = row?.payload ?? {};

  // Automation/admin surfaces: keep hidden from non-admins to avoid leaking endpoints/secrets.
  if (
    aggType === 'workflow' ||
    aggType === 'workflow_run' ||
    aggType === 'webhook_subscription' ||
    aggType === 'webhook_delivery' ||
    aggType === 'approval_settings' ||
    eventType.startsWith('workflow.') ||
    eventType.startsWith('webhook.') ||
    eventType.startsWith('approval_settings.')
  ) {
    return false;
  }

  // ChangeSets/approvals can include diffs/ops; keep them scoped to the requesting actor for non-admins.
  if (aggType === 'changeset' || eventType.startsWith('changeset.')) {
    const cs = (payload as any)?.changeset;
    if (cs && String(cs.actorType ?? '') === actor.actorType && String(cs.actorId ?? '') === actor.actorId) return true;
    if ((payload as any)?.changeset_id) {
      const id = String((payload as any).changeset_id);
      const [rowCs] = await db
        .select({ actorType: changesets.actorType, actorId: changesets.actorId })
        .from(changesets)
        .where(and(eq(changesets.workspaceId, actor.workspaceId), eq(changesets.id, id)))
        .limit(1);
      return Boolean(rowCs && String(rowCs.actorType) === actor.actorType && String(rowCs.actorId) === actor.actorId);
    }
    return false;
  }

  if (aggType === 'approval' || eventType.startsWith('approval.')) {
    const csId = String((payload as any)?.changeset_id ?? '');
    if (!csId) return false;
    const [rowCs] = await db
      .select({ actorType: changesets.actorType, actorId: changesets.actorId })
      .from(changesets)
      .where(and(eq(changesets.workspaceId, actor.workspaceId), eq(changesets.id, csId)))
      .limit(1);
    return Boolean(rowCs && String(rowCs.actorType) === actor.actorType && String(rowCs.actorId) === actor.actorId);
  }

  const checkTaskId = async (taskId: string) => {
    try {
      await requireTaskAccess(db, actor, taskId, 'read');
      return true;
    } catch {
      return false;
    }
  };

  if (aggType === 'list') {
    const listId = String(row?.aggregateId ?? '');
    try {
      await requireListAccess(db, actor, listId, 'read');
      return true;
    } catch {
      return false;
    }
  }

  if (aggType === 'list_member') {
    const listId = String((payload as any)?.list_id ?? '');
    if (!z.string().uuid().safeParse(listId).success) return false;
    try {
      await requireListAccess(db, actor, listId, 'read');
      return true;
    } catch {
      return false;
    }
  }

  if (aggType === 'task') {
    const taskId = String(row?.aggregateId ?? '');
    if (!z.string().uuid().safeParse(taskId).success) return false;
    return await checkTaskId(taskId);
  }

  if (aggType === 'task_link' || aggType === 'task_attachment' || aggType === 'task_watcher' || aggType === 'task_comment') {
    const taskId = String((payload as any)?.task_id ?? '');
    if (!z.string().uuid().safeParse(taskId).success) return false;
    return await checkTaskId(taskId);
  }

  if (aggType === 'task_dependency') {
    const a = String((payload as any)?.blocker_task_id ?? '');
    const b = String((payload as any)?.blocked_task_id ?? '');
    if (!z.string().uuid().safeParse(a).success || !z.string().uuid().safeParse(b).success) return false;
    return (await checkTaskId(a)) && (await checkTaskId(b));
  }

  if (aggType === 'time_block') {
    const tb = (payload as any)?.time_block;
    const taskId = String(tb?.taskId ?? '');
    if (!taskId) return true;
    if (!z.string().uuid().safeParse(taskId).success) return false;
    return await checkTaskId(taskId);
  }

  // Default: allow. (Notifications, agent runs, etc are workspace-level.)
  return true;
}

function isLoopbackIp(ip: string | undefined | null) {
  if (!ip) return false;
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function devBootstrapEnabled(req: any) {
  // Dev helper: only allow from localhost/loopback to prevent accidental exposure.
  if (!isLoopbackIp(req.ip)) return false;

  // If explicitly enabled, allow. Otherwise, allow only when DATABASE_URL points to localhost.
  if (process.env.TASK_OS_DEV_BOOTSTRAP === '1') return true;
  const dbUrl = process.env.DATABASE_URL ?? '';
  return dbUrl.includes('localhost') || dbUrl.includes('127.0.0.1');
}

function stripRRuleUntilAndCount(rrule: string) {
  return rrule
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((seg) => {
      const u = seg.toUpperCase();
      return !u.startsWith('UNTIL=') && !u.startsWith('COUNT=');
    })
    .join(';');
}

function setRRuleUntil(rrule: string, untilIsoUtc: string) {
  const base = stripRRuleUntilAndCount(rrule);
  return `${base};UNTIL=${untilIsoUtc}`;
}

function icsEscapeText(input: string) {
  // RFC5545 TEXT escaping: backslash, semicolon, comma, newline.
  return input
    .replaceAll('\\', '\\\\')
    .replaceAll(';', '\\;')
    .replaceAll(',', '\\,')
    .replaceAll('\r\n', '\\n')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\n');
}

function icsDateUtc(d: Date) {
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`
  );
}

function xmlEscape(input: string) {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function taskEtag(task: any) {
  const id = String(task?.id ?? '');
  const v = Number(task?.version ?? 0);
  // Strong ETag, stable per task version.
  return `"taskos:${id}:v${v}"`;
}

async function loadWorkspaceNotificationSettingsRow(db: any, workspaceId: string) {
  const [row] = await db
    .select()
    .from(workspaceNotificationSettings)
    .where(eq(workspaceNotificationSettings.workspaceId, workspaceId))
    .limit(1);
  return row ?? defaultWorkspaceNotificationSettings(workspaceId);
}

async function loadWorkspaceApprovalSettingsRow(db: any, workspaceId: string) {
  const [row] = await db
    .select()
    .from(workspaceApprovalSettings)
    .where(eq(workspaceApprovalSettings.workspaceId, workspaceId))
    .limit(1);
  return row ?? defaultWorkspaceApprovalSettings(workspaceId);
}

function addMinutes(d: Date, minutes: number) {
  return new Date(d.getTime() + minutes * 60_000);
}

async function createApprovalRowForChangeset(opts: { tx: any; workspaceId: string; changesetId: string; actor: Actor }) {
  const now = new Date();
  const settings: any = await loadWorkspaceApprovalSettingsRow(opts.tx, opts.workspaceId);
  const ttlMin = typeof settings.defaultTtlMinutes === 'number' ? settings.defaultTtlMinutes : null;
  const slaMin = typeof settings.defaultSlaMinutes === 'number' ? settings.defaultSlaMinutes : null;
  const escMin = typeof settings.escalateAfterMinutes === 'number' ? settings.escalateAfterMinutes : null;

  const [appr] = await opts.tx
    .insert(approvals)
    .values({
      workspaceId: opts.workspaceId,
      changesetId: opts.changesetId,
      expiresAt: ttlMin ? addMinutes(now, ttlMin) : null,
      slaDueAt: slaMin ? addMinutes(now, slaMin) : null,
      escalateAt: escMin ? addMinutes(now, escMin) : null
    } as any)
    .returning();

  if (!appr) {
    throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create approval' });
  }
  return appr;
}

async function upsertTaskEmbeddingRow(opts: { tx: any; workspaceId: string; task: any }) {
  const t = opts.task ?? null;
  if (!t?.id) return;
  const title = String(t.title ?? '').trim();
  const desc = typeof t.description === 'string' ? t.description : '';
  const text = `${title}\n\n${desc}`.trim();
  const contentHash = hashTextSha256Hex(text);
  const vector = fakeEmbed(text, DEFAULT_EMBED_DIMS);
  const now = new Date();

  await opts.tx
    .insert(embeddings)
    .values({
      workspaceId: opts.workspaceId,
      resourceType: 'task',
      resourceId: t.id,
      model: DEFAULT_EMBED_MODEL,
      dims: DEFAULT_EMBED_DIMS,
      vector,
      contentHash,
      createdAt: now,
      updatedAt: now
    } as any)
    .onConflictDoUpdate({
      target: [embeddings.workspaceId, embeddings.resourceType, embeddings.resourceId, embeddings.model],
      set: { vector, contentHash, updatedAt: now } as any
    });
}

function normalizeEtagsHeaderValue(v: string) {
  return v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s.toUpperCase().startsWith('W/') ? s.slice(2).trim() : s));
}

function ifMatchAllowsUpdate(opts: { ifMatch: string | undefined; currentEtag: string }) {
  const raw = (opts.ifMatch ?? '').trim();
  if (!raw) return { ok: false, reason: 'missing' as const };
  const tags = normalizeEtagsHeaderValue(raw);
  if (tags.includes('*')) return { ok: true as const };
  return { ok: tags.includes(opts.currentEtag) as true | false, reason: 'mismatch' as const };
}

function ifNoneMatchAllowsCreate(opts: { ifNoneMatch: string | undefined; exists: boolean }) {
  const raw = (opts.ifNoneMatch ?? '').trim();
  if (!raw) return { ok: true as const };
  const tags = normalizeEtagsHeaderValue(raw);
  if (tags.includes('*')) return { ok: !opts.exists as true | false };
  // If-None-Match with explicit tags: best-effort; if resource exists, block.
  return { ok: !opts.exists as true | false };
}

function caldavUidForTaskRow(task: any) {
  const src = typeof task?.sourceType === 'string' ? String(task.sourceType) : '';
  const ref = typeof task?.sourceRef === 'string' ? String(task.sourceRef).trim() : '';
  if (src === 'integration' && ref) return ref;
  return String(task?.id ?? '');
}

function caldavActorFrom(actor: Actor): Actor {
  // For auditability we keep actorId as the underlying user id, but we attribute CalDAV traffic as "integration".
  return actor.actorType === 'integration' ? actor : { ...actor, actorType: 'integration' };
}

function renderVtodoForTask(task: any, uid: string) {
  const lines: string[] = [];
  lines.push('BEGIN:VCALENDAR');
  lines.push('VERSION:2.0');
  lines.push('PRODID:-//Task OS//EN');
  lines.push('CALSCALE:GREGORIAN');
  lines.push('METHOD:PUBLISH');

  lines.push('BEGIN:VTODO');
  lines.push(`UID:${icsEscapeText(uid)}`);
  lines.push(`DTSTAMP:${icsDateUtc(new Date(task.updatedAt ?? task.createdAt ?? Date.now()))}`);
  lines.push(`SUMMARY:${icsEscapeText(String(task.title ?? ''))}`);
  if (task.description) lines.push(`DESCRIPTION:${icsEscapeText(String(task.description))}`);

  const status = String(task.status ?? 'todo');
  if (status === 'done') lines.push('STATUS:COMPLETED');
  else if (status === 'doing') lines.push('STATUS:IN-PROCESS');
  else if (status === 'canceled') lines.push('STATUS:CANCELLED');
  else lines.push('STATUS:NEEDS-ACTION');

  if (task.startAt) lines.push(`DTSTART:${icsDateUtc(new Date(task.startAt))}`);
  if (task.dueAt) lines.push(`DUE:${icsDateUtc(new Date(task.dueAt))}`);
  if (task.rrule) lines.push(`RRULE:${String(task.rrule)}`);
  if (task.rruleTzid) lines.push(`X-TASKOS-RRULE-TZID:${icsEscapeText(String(task.rruleTzid))}`);

  const tags = Array.isArray(task.tags) ? task.tags : [];
  if (tags.length) lines.push(`CATEGORIES:${tags.map((x: any) => icsEscapeText(String(x))).join(',')}`);

  const p = Number(task.priority ?? 0);
  if (Number.isFinite(p) && p > 0) lines.push(`PRIORITY:${Math.max(1, Math.min(9, p))}`);

  lines.push(`X-TASKOS-ID:${icsEscapeText(String(task.id ?? ''))}`);
  lines.push(`X-TASKOS-VERSION:${icsEscapeText(String(task.version ?? ''))}`);
  lines.push('END:VTODO');

  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}

export async function registerRoutes(app: FastifyInstance) {
  const s3Cfg = loadS3ConfigFromEnv();
  const s3 = s3Cfg ? createS3Client(s3Cfg) : null;

  registerSystemRoutes(app);

  // Auth endpoints for HttpOnly cookie-based authentication
  // Login: exchange a token for an HttpOnly cookie
  // Login with token OR email/password
  app.post('/auth/login', async (req, reply) => {
    const body = z.object({
      token: z.string().min(1).optional(),
      email: z.string().email().optional(),
      password: z.string().min(1).optional(),
      return_token: z.boolean().optional()
    }).parse(req.body ?? {});

    const now = new Date();
    const returnToken = body.return_token ?? false;

    // If token provided, use token-based auth (original behavior)
    if (body.token) {
      const tokenHash = sha256Hex(body.token);
      const rows = await app.db
        .select()
        .from(authTokens)
        .where(and(eq(authTokens.tokenHash, tokenHash), eq(authTokens.isRevoked, false)))
        .limit(1);

      const row = rows[0];
      if (!row) {
        throw new ApiError({ code: 'UNAUTHORIZED', statusCode: 401, message: 'Invalid token' });
      }

      reply.setCookie('task_os_token', body.token, {
        httpOnly: true,
        secure: false,
        sameSite: 'lax',
        path: '/',
        maxAge: 30 * 24 * 60 * 60
      });

      return {
        actor: {
          workspaceId: row.workspaceId,
          actorType: row.actorType,
          actorId: row.actorId,
          scopes: row.scopes ?? []
        }
      };
    }

    // If email and password provided, use password-based auth
    if (body.email && body.password) {
      const email = body.email.toLowerCase().trim();
      const passwordCandidates = buildPasswordCandidates(body.password);
      const passwordDiagnostics = getPasswordDiagnostics(body.password);
      try {
        // Find user by email
        const user = await getUserByEmail({ db: app.db, email });
        if (!user || !user.passwordHash) {
          req.log.info(
            { email, returnToken, passwordCandidates: passwordCandidates.length, ...passwordDiagnostics },
            'Password login rejected: user not found or no password hash'
          );
          throw new ApiError({ code: 'UNAUTHORIZED', statusCode: 401, message: 'Invalid email or password' });
        }

        // Verify password.
        // Legacy/bad hash values can throw from bcrypt.compare; treat as invalid creds.
        let isValidPassword = false;
        for (const candidate of passwordCandidates) {
          try {
            if (await compare(candidate, user.passwordHash)) {
              isValidPassword = true;
              break;
            }
          } catch (err) {
            req.log.warn({ err, userId: user.id }, 'Password hash verification failed');
            throw new ApiError({ code: 'UNAUTHORIZED', statusCode: 401, message: 'Invalid email or password' });
          }
        }
        if (!isValidPassword) {
          req.log.info(
            { email, userId: user.id, returnToken, passwordCandidates: passwordCandidates.length, ...passwordDiagnostics },
            'Password login rejected: password mismatch'
          );
          throw new ApiError({ code: 'UNAUTHORIZED', statusCode: 401, message: 'Invalid email or password' });
        }

        // Get user's first workspace
        let workspace = await getFirstWorkspaceForUser({ db: app.db, userId: user.id });
        if (!workspace) {
          // User has no workspace - create one
          const [newWorkspace] = await app.db
            .insert(workspaces)
            .values({
              name: `${user.displayName}'s Workspace`,
              isPersonal: true,
              createdAt: now
            })
            .returning();

          if (!newWorkspace) {
            throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create workspace' });
          }
          workspace = { id: newWorkspace.id, name: newWorkspace.name };

          await app.db.insert(workspaceMembers).values({
            workspaceId: newWorkspace.id,
            userId: user.id,
            role: 'boss',
            createdAt: now
          });

          await app.db.insert(lists).values({
            workspaceId: newWorkspace.id,
            name: 'Inbox',
            sortOrder: 0,
            status: 'active',
            createdAt: now,
            updatedAt: now
          });
        }

        // Generate auth token
        const token = `pwd_${randomUUID().replaceAll('-', '')}`;
        const tokenHash = sha256Hex(token);

        await app.db.insert(authTokens).values({
          workspaceId: workspace.id,
          actorType: 'human',
          actorId: user.id,
          tokenHash,
          scopes: ['read', 'write', 'approve'],
          createdAt: now
        });

        reply.setCookie('task_os_token', token, {
          httpOnly: true,
          secure: false,
          sameSite: 'lax',
          path: '/',
          maxAge: 30 * 24 * 60 * 60
        });

        const response: any = {
          ok: true,
          user: {
            id: user.id,
            email: user.email,
            displayName: user.displayName
          },
          workspace: {
            id: workspace.id,
            name: workspace.name
          }
        };

        // Include token in response for desktop clients
        if (returnToken) {
          response.token = token;
        }

        return response;
      } catch (err) {
        if (err instanceof ApiError) {
          throw err;
        }
        req.log.error({ err, email }, 'Password login failed unexpectedly');
        throw new ApiError({ code: 'UNAUTHORIZED', statusCode: 401, message: 'Invalid email or password' });
      }
    }

    throw new ApiError({ code: 'BAD_REQUEST', statusCode: 400, message: 'Either token or email/password is required' });
  });

  // Logout: clear the auth cookie
  app.post('/auth/logout', async (req, reply) => {
    reply.setCookie('task_os_token', '', {
      path: '/',
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      maxAge: 0
    });
    return { ok: true };
  });

  // GET logout: browser redirect clears cookie reliably
  app.get('/auth/logout', async (req, reply) => {
    reply.setCookie('task_os_token', '', {
      path: '/',
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      maxAge: 0
    });
    reply.redirect('/');
  });

  // Check auth status
  app.get('/auth/me', async (req) => {
    const actor = await requireActor(app.db, req);
    return { actor };
  });

  // --- Email Verification Code Authentication ---

  // Rate limiting cache for verification code requests (in-memory, per instance)
  const emailRateLimitMap = new Map<string, { count: number; resetAt: number }>();
  const ipRateLimitMap = new Map<string, { count: number; resetAt: number }>();

  function checkRateLimit(map: Map<string, { count: number; resetAt: number }>, key: string, maxCount: number, windowMs: number): boolean {
    const now = Date.now();
    const entry = map.get(key);
    if (!entry || now > entry.resetAt) {
      map.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (entry.count >= maxCount) {
      return false;
    }
    entry.count++;
    return true;
  }

  // Cleanup old entries every 5 minutes
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of emailRateLimitMap.entries()) {
      if (now > entry.resetAt) emailRateLimitMap.delete(key);
    }
    for (const [key, entry] of ipRateLimitMap.entries()) {
      if (now > entry.resetAt) ipRateLimitMap.delete(key);
    }
  }, 5 * 60 * 1000);

  // Send verification code to email
  app.post('/auth/email/code', async (req, reply) => {
    const body = z.object({
      email: z.string().email('Invalid email format')
    }).parse(req.body ?? {});

    const email = body.email.toLowerCase().trim();

    // Check IP rate limit (3 requests per minute per IP)
    const clientIp = (req as any).ip || 'unknown';
    if (!checkRateLimit(ipRateLimitMap, clientIp, 3, 60_000)) {
      throw new ApiError({ code: 'RATE_LIMITED', statusCode: 429, message: 'Too many requests. Please wait a moment.' });
    }

    // Check email rate limit (1 request per 60 seconds per email)
    if (!checkRateLimit(emailRateLimitMap, email, 1, 60_000)) {
      throw new ApiError({ code: 'RATE_LIMITED', statusCode: 429, message: 'Please wait 60 seconds before requesting a new code.' });
    }

    // Ensure system workspace exists
    await ensureSystemWorkspace(app.db);

    // Generate 6-digit verification code
    const code = Math.floor(100000 + Math.random() * 900000).toString();

    // Hash the code with bcrypt
    const hashedCode = await hash(code, 10);

    // Set expiration to 5 minutes from now
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    const now = new Date();

    // Invalidate any existing unused codes for this email
    await app.db
      .update(emailVerificationCodes)
      .set({ isUsed: true, usedAt: now })
      .where(and(
        eq(emailVerificationCodes.email, email),
        eq(emailVerificationCodes.isUsed, false)
      ));

    // Store the new code
    await app.db.insert(emailVerificationCodes).values({
      email,
      code: hashedCode,
      purpose: 'login',
      expiresAt,
      createdAt: now
    });

    // In development mode, skip email sending and return the code
    const isDev = process.env.NODE_ENV !== 'production' || process.env.TASK_OS_DEV_EMAIL === '1';

    if (isDev) {
      // Dev mode: return the code directly for testing
      return {
        ok: true,
        message: 'Verification code sent (dev mode)',
        _dev_code: code // Only in dev mode
      };
    }

    // Send verification email
    const result = await sendVerificationCodeEmail({
      db: app.db,
      toEmail: email,
      code,
      expiresInMinutes: 5
    });

    if (!result.ok) {
      throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: `Failed to send email: ${result.error}` });
    }

    return { ok: true, message: 'Verification code sent' };
  });

  // Verify code and login/register
  app.post('/auth/email/verify', async (req, reply) => {
    const body = z.object({
      email: z.string().email('Invalid email format'),
      code: z.string().length(6, 'Code must be 6 digits'),
      displayName: z.string().min(1).max(100).optional()
    }).parse(req.body ?? {});

    const email = body.email.toLowerCase().trim();
    const now = new Date();

    // Check if user already exists
    const existingUser = await getUserByEmail({ db: app.db, email });

    // Find the most recent valid code for this email (unused or recently used for new user registration)
    const [verificationRecord] = await app.db
      .select()
      .from(emailVerificationCodes)
      .where(and(
        eq(emailVerificationCodes.email, email),
        gt(emailVerificationCodes.expiresAt, now) // Not expired (expiresAt > now)
      ))
      .orderBy(desc(emailVerificationCodes.createdAt))
      .limit(1);

    if (!verificationRecord) {
      throw new ApiError({ code: 'BAD_REQUEST', statusCode: 400, message: 'Invalid or expired verification code' });
    }

    // Check if code was already used and user exists (then it's a real "already used")
    if (verificationRecord.isUsed && existingUser) {
      throw new ApiError({ code: 'BAD_REQUEST', statusCode: 400, message: 'Verification code already used. Please request a new code.' });
    }

    // Check attempt limit
    if (verificationRecord.attempts >= 5) {
      throw new ApiError({ code: 'BAD_REQUEST', statusCode: 400, message: 'Too many failed attempts. Please request a new code.' });
    }

    // Verify the code
    const isValidCode = await compare(body.code, verificationRecord.code);

    if (!isValidCode) {
      // Increment attempts
      await app.db
        .update(emailVerificationCodes)
        .set({ attempts: verificationRecord.attempts + 1 })
        .where(eq(emailVerificationCodes.id, verificationRecord.id));

      const remaining = 5 - (verificationRecord.attempts + 1);
      throw new ApiError({
        code: 'BAD_REQUEST',
        statusCode: 400,
        message: `Invalid verification code. ${remaining} attempts remaining.`
      });
    }

    // If user exists, just log them in
    if (existingUser) {
      // Mark code as used
      await app.db
        .update(emailVerificationCodes)
        .set({ isUsed: true, usedAt: now })
        .where(eq(emailVerificationCodes.id, verificationRecord.id));

      // Get user's first workspace
      let workspace = await getFirstWorkspaceForUser({ db: app.db, userId: existingUser.id });
      if (!workspace) {
        // User exists but has no workspace - create one
        const [newWorkspace] = await app.db
          .insert(workspaces)
          .values({
            name: `${existingUser.displayName}'s Workspace`,
            isPersonal: true,
            createdAt: now
          })
          .returning();

        if (!newWorkspace) {
          throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create workspace' });
        }
        workspace = { id: newWorkspace.id, name: newWorkspace.name };

        await app.db.insert(workspaceMembers).values({
          workspaceId: newWorkspace.id,
          userId: existingUser.id,
          role: 'boss',
          createdAt: now
        });

        await app.db.insert(lists).values({
          workspaceId: newWorkspace.id,
          name: 'Inbox',
          sortOrder: 0,
          status: 'active',
          createdAt: now,
          updatedAt: now
        });
      }

      // Generate auth token
      const token = `email_${randomUUID().replaceAll('-', '')}`;
      const tokenHash = sha256Hex(token);

      await app.db.insert(authTokens).values({
        workspaceId: workspace.id,
        actorType: 'human',
        actorId: existingUser.id,
        tokenHash,
        scopes: ['read', 'write', 'approve'],
        createdAt: now
      });

      reply.setCookie('task_os_token', token, {
        httpOnly: true,
        secure: false, // TODO: Enable HTTPS and change to true
        sameSite: 'lax',
        path: '/',
        maxAge: 30 * 24 * 60 * 60
      });

      return {
        ok: true,
        is_new_user: false,
        user: {
          id: existingUser.id,
          email: existingUser.email,
          displayName: existingUser.displayName
        },
        workspace: {
          id: workspace.id,
          name: workspace.name
        }
      };
    }

    // New user - need displayName
    if (!body.displayName) {
      // Don't mark code as used yet - just return that we need displayName
      return {
        ok: true,
        is_new_user: true,
        need_display_name: true,
        user: null,
        workspace: null
      };
    }

    // New user with displayName - create account
    // Mark code as used
    await app.db
      .update(emailVerificationCodes)
      .set({ isUsed: true, usedAt: now })
      .where(eq(emailVerificationCodes.id, verificationRecord.id));

    const displayName = body.displayName;

    const [newUser] = await app.db
      .insert(users)
      .values({
        email,
        displayName,
        createdAt: now
      })
      .returning();

    if (!newUser) {
      throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create user' });
    }

    // Create workspace
    const [newWorkspace] = await app.db
      .insert(workspaces)
      .values({
        name: `${displayName}'s Workspace`,
        isPersonal: true,
        createdAt: now
      })
      .returning();

    if (!newWorkspace) {
      throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create workspace' });
    }

    // Add user to workspace as boss
    await app.db.insert(workspaceMembers).values({
      workspaceId: newWorkspace.id,
      userId: newUser.id,
      role: 'boss',
      createdAt: now
    });

    // Create default "Inbox" list
    await app.db.insert(lists).values({
      workspaceId: newWorkspace.id,
      name: 'Inbox',
      sortOrder: 0,
      status: 'active',
      createdAt: now,
      updatedAt: now
    });

    // Generate auth token
    const token = `email_${randomUUID().replaceAll('-', '')}`;
    const tokenHash = sha256Hex(token);

    await app.db.insert(authTokens).values({
      workspaceId: newWorkspace.id,
      actorType: 'human',
      actorId: newUser.id,
      tokenHash,
      scopes: ['read', 'write', 'approve'],
      createdAt: now
    });

    reply.setCookie('task_os_token', token, {
      httpOnly: true,
      secure: false, // TODO: Enable HTTPS and change to true
      sameSite: 'lax',
      path: '/',
      maxAge: 30 * 24 * 60 * 60
    });

    return {
      ok: true,
      is_new_user: true,
      user: {
        id: newUser.id,
        email: newUser.email,
        displayName: newUser.displayName
      },
      workspace: {
        id: newWorkspace.id,
        name: newWorkspace.name
      }
    };
  });

  // --- Password-based Authentication ---

  // Register with email and password
  app.post('/auth/register', async (req, reply) => {
    const body = z.object({
      email: z.string().email('Invalid email format'),
      password: z.string().min(6, 'Password must be at least 6 characters'),
      displayName: z.string().min(1, 'Display name is required').max(100, 'Display name too long'),
      return_token: z.boolean().optional()
    }).parse(req.body ?? {});

    const email = body.email.toLowerCase().trim();
    const displayName = body.displayName.trim();
    const now = new Date();
    const returnToken = body.return_token ?? false;
    const readPgCode = (e: any): string | undefined => e?.code ?? e?.cause?.code;
    const readPgConstraint = (e: any): string | undefined => e?.constraint ?? e?.cause?.constraint;
    try {
      // Check if user already exists
      const existingUser = await getUserByEmail({ db: app.db, email });
      if (existingUser) {
        throw new ApiError({ code: 'BAD_REQUEST', statusCode: 400, message: 'Email already registered' });
      }

      // Hash password with bcrypt
      const passwordHash = await hash(body.password, 10);

      // Create user with password
      const [newUser] = await app.db
        .insert(users)
        .values({
          email,
          displayName,
          passwordHash,
          createdAt: now
        })
        .returning();

      if (!newUser) {
        throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create user' });
      }

      // Create workspace (name must be globally unique; retry with suffix on collision).
      const workspaceBaseName = `${displayName}'s Workspace`;
      let newWorkspace:
        | {
            id: string;
            name: string;
          }
        | undefined;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidateName =
          attempt === 0
            ? workspaceBaseName
            : `${workspaceBaseName} (${generateShortId().slice(0, 6)})`;
        try {
          const [insertedWorkspace] = await app.db
            .insert(workspaces)
            .values({
              name: candidateName,
              isPersonal: true,
              createdAt: now
            })
            .returning();
          newWorkspace = insertedWorkspace;
          break;
        } catch (workspaceErr: any) {
          const code = readPgCode(workspaceErr);
          if (code === '23505') {
            continue;
          }
          throw workspaceErr;
        }
      }

      if (!newWorkspace) {
        throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create workspace' });
      }

      // Add user to workspace as boss
      await app.db.insert(workspaceMembers).values({
        workspaceId: newWorkspace.id,
        userId: newUser.id,
        role: 'boss',
        createdAt: now
      });

      // Create default Inbox list
      await app.db.insert(lists).values({
        workspaceId: newWorkspace.id,
        name: 'Inbox',
        sortOrder: 0,
        status: 'active',
        createdAt: now,
        updatedAt: now
      });

      // Send welcome email (non-blocking)
      sendWelcomeEmail({ db: app.db, toEmail: email, displayName }).catch(() => {
        // Ignore email errors during registration
      });

      // Generate auth token
      const token = `pwd_${randomUUID().replaceAll('-', '')}`;
      const tokenHash = sha256Hex(token);

      await app.db.insert(authTokens).values({
        workspaceId: newWorkspace.id,
        actorType: 'human',
        actorId: newUser.id,
        tokenHash,
        scopes: ['read', 'write', 'approve'],
        createdAt: now
      });

      reply.setCookie('task_os_token', token, {
        httpOnly: true,
        secure: false, // TODO: Enable HTTPS and change to true
        sameSite: 'lax',
        path: '/',
        maxAge: 30 * 24 * 60 * 60
      });

      const response: any = {
        ok: true,
        user: {
          id: newUser.id,
          email: newUser.email,
          displayName: newUser.displayName
        },
        workspace: {
          id: newWorkspace.id,
          name: newWorkspace.name
        }
      };

      // Include token in response for desktop clients
      if (returnToken) {
        response.token = token;
      }

      return response;
    } catch (err: any) {
      if (err instanceof ApiError) {
        throw err;
      }
      const pgCode = readPgCode(err);
      const pgConstraint = readPgConstraint(err);
      // PostgreSQL unique violation for email uniqueness.
      if (pgCode === '23505' && pgConstraint === 'users_email_uq') {
        throw new ApiError({ code: 'BAD_REQUEST', statusCode: 400, message: 'Email already registered' });
      }
      req.log.error({ err, email, pgCode, pgConstraint }, 'Password registration failed unexpectedly');
      throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Registration failed, please try again' });
    }
  });

  // Helper function to send welcome email
  async function sendWelcomeEmail({ db, toEmail, displayName }: { db: any; toEmail: string; displayName: string }) {
    try {
      const { sendEmail } = await import('../domain/email_dispatch.js');
      await sendEmail({
        db,
        to: toEmail,
        subject: 'Welcome to Task OS!',
        html: `<p>Hi ${displayName},</p><p>Welcome to Task OS! Your account has been successfully created.</p><p>You can now start managing your tasks and lists.</p>`
      });
    } catch {
      // Silent fail
    }
  }

  app.get('/metrics', async (req, reply) => {
    // MVP: allow unauthenticated metrics from localhost, otherwise require admin+read.
    if (!isLoopbackIp((req as any).ip)) {
      const actor = await requireActor(app.db, req);
      requireScope(actor, 'read');
      requireWorkspaceRoleAtLeast(actor, 'boss');
    }
    reply.header('content-type', 'application/json; charset=utf-8');
    return snapshotMetrics();
  });

  // --- Dev bootstrap ---
  // One-click local dev bootstrap for the web UI (avoid manual token copy).
  app.post('/dev/bootstrap', async (req, reply) => {
    if (!devBootstrapEnabled(req)) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Dev bootstrap disabled' });
    }

    const now = new Date();
    const WORKSPACE_NAME = process.env.SEED_WORKSPACE_NAME ?? 'Demo Workspace';
    const USER_EMAIL = process.env.SEED_USER_EMAIL ?? 'demo@example.com';
    const USER_NAME = process.env.SEED_USER_NAME ?? 'Demo User';
    const AGENT_NAME = process.env.SEED_AGENT_NAME ?? 'demo-agent';

    const ws =
      (await app.db.select().from(workspaces).where(eq(workspaces.name, WORKSPACE_NAME)).limit(1))[0] ??
      (await app.db.insert(workspaces).values({ name: WORKSPACE_NAME, createdAt: now }).returning())[0];
    if (!ws) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create workspace' });

    const user =
      (await app.db.select().from(users).where(eq(users.email, USER_EMAIL)).limit(1))[0] ??
      (
        await app.db
          .insert(users)
          .values({ email: USER_EMAIL, displayName: USER_NAME, createdAt: now })
          .returning()
      )[0];
    if (!user) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create user' });

    const member =
      (
        await app.db
          .select()
          .from(workspaceMembers)
          .where(and(eq(workspaceMembers.workspaceId, ws.id), eq(workspaceMembers.userId, user.id)))
          .limit(1)
      )[0] ??
      (
        await app.db
          .insert(workspaceMembers)
          .values({ workspaceId: ws.id, userId: user.id, role: 'boss', createdAt: now })
          .returning()
      )[0];
    if (!member) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create member' });

    const inboxList =
      (
        await app.db
          .select()
          .from(lists)
          .where(and(eq(lists.workspaceId, ws.id), eq(lists.name, 'Inbox')))
          .limit(1)
      )[0] ??
      (
        await app.db
          .insert(lists)
          .values({ workspaceId: ws.id, name: 'Inbox', sortOrder: 0, createdAt: now, updatedAt: now })
          .returning()
      )[0];
    if (!inboxList) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create list' });

    const agent =
      (
        await app.db
          .select()
          .from(agentPrincipals)
          .where(and(eq(agentPrincipals.workspaceId, ws.id), eq(agentPrincipals.name, AGENT_NAME)))
          .limit(1)
      )[0] ??
      (
        await app.db
          .insert(agentPrincipals)
          .values({ workspaceId: ws.id, name: AGENT_NAME, createdAt: now })
          .returning()
      )[0];
    if (!agent) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create agent principal' });

    // Revoke old demo tokens and create new ones each run (so the output stays usable).
    await app.db
      .update(authTokens)
      .set({ isRevoked: true, revokedAt: now })
      .where(
        and(
          eq(authTokens.workspaceId, ws.id),
          or(
            and(eq(authTokens.actorType, 'human'), eq(authTokens.actorId, user.id)),
            and(eq(authTokens.actorType, 'agent'), eq(authTokens.actorId, agent.id))
          )
        )
      );

    const humanToken = `human_${randomUUID().replaceAll('-', '')}`;
    const agentToken = `agent_${randomUUID().replaceAll('-', '')}`;

    await app.db.insert(authTokens).values([
      {
        workspaceId: ws.id,
        actorType: 'human',
        actorId: user.id,
        tokenHash: sha256Hex(humanToken),
        scopes: ['read', 'write', 'approve']
      },
      {
        workspaceId: ws.id,
        actorType: 'agent',
        actorId: agent.id,
        tokenHash: sha256Hex(agentToken),
        scopes: ['read', 'write']
      }
    ]);

    // Best-effort: write tokens to the same file as `pnpm -C apps/api seed` for manual copy.
    try {
      const here = path.dirname(fileURLToPath(import.meta.url));
      const outPath = path.join(here, '..', '..', '.dev.tokens.json');
      await fs.writeFile(
        outPath,
        JSON.stringify(
          {
            workspace: { id: ws.id, name: ws.name },
            user: { id: user.id, email: user.email, display_name: user.displayName },
            list: { id: inboxList.id, name: inboxList.name },
            tokens: { human: humanToken, agent: agentToken }
          },
          null,
          2
        ) + '\n',
        'utf8'
      );
    } catch {
      // Ignore: endpoint should still return usable tokens.
    }

    reply.status(201);
    return {
      workspace: { id: ws.id, name: ws.name },
      user: { id: user.id, email: user.email, display_name: user.displayName },
      list: { id: inboxList.id, name: inboxList.name },
      tokens: { human: humanToken, agent: agentToken }
    };
  });

  // --- Query API ---
  app.get('/me', async (req) => {
    const actor = await requireActor(app.db, req);
    return { actor };
  });

  // --- Workspace Management API ---

  // Get all workspaces for the current user, including the personal workspace.
  app.get('/workspaces', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const userWorkspaces = await app.db
      .select({ workspace: workspaces, member: workspaceMembers })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
      .where(and(
        eq(workspaceMembers.userId, actor.actorId),
        or(
          eq(workspaces.isPersonal, false),
          eq(workspaceMembers.role, 'boss')
        )
      ));

    return {
      workspaces: userWorkspaces.map((r: any) => ({
        id: r.workspace.id,
        name: r.workspace.name,
        role: r.member.role,
        isPersonal: Boolean(r.workspace.isPersonal),
        createdAt: r.workspace.createdAt
      }))
    };
  });

  // Create a new workspace
  app.post('/workspaces', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');
    if (actor.actorType !== 'human') {
      const body = (req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null);
      const attemptedName = body && typeof body.name === 'string' ? body.name : null;
      try {
        await app.db.insert(auditEvents).values({
          workspaceId: actor.workspaceId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          requestId: req.id,
          changesetId: null,
          agentRunId: null,
          eventType: 'workspace.create.denied',
          resourceType: 'workspace',
          resourceId: actor.workspaceId,
          before: null,
          after: {
            deniedReason: 'actor_type_not_human',
            requiredActorType: 'human',
            actorType: actor.actorType,
            attemptedName
          }
        });
      } catch {
        // Keep authz behavior deterministic even if audit insertion fails.
      }
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only user token can create workspace' });
    }

    const body = z.object({
      name: z.string().min(1).max(100),
      founderFeishuOpenId: z.string().min(1, 'Founder Feishu open_id is required')
    }).parse(req.body);
    const founderFeishuOpenId = body.founderFeishuOpenId.trim();
    if (!founderFeishuOpenId) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Founder Feishu open_id is required' });
    }

    const [feishuConflict] = await app.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.feishuOpenId, founderFeishuOpenId), ne(users.id, actor.actorId)))
      .limit(1);
    if (feishuConflict) {
      throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Feishu open_id already bound to another user' });
    }

    const now = new Date();
    await app.db
      .update(users)
      .set({ feishuOpenId: founderFeishuOpenId })
      .where(eq(users.id, actor.actorId));

    const [newWorkspace] = await app.db
      .insert(workspaces)
      .values({ name: body.name, createdAt: now })
      .returning();

    // Add user as boss
    await app.db.insert(workspaceMembers).values({
      workspaceId: newWorkspace.id,
      userId: actor.actorId,
      role: 'boss',
      createdAt: now
    });

    // Create default "Inbox" list
    await app.db.insert(lists).values({
      workspaceId: newWorkspace.id,
      name: 'Inbox',
      access: 'workspace',
      status: 'active',
      createdAt: now
    });

    return { workspace: { id: newWorkspace.id, name: newWorkspace.name, createdAt: newWorkspace.createdAt } };
  });

  app.post('/workspaces/:id/switch', async (req, reply) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only user token can switch workspace' });
    }

    const params = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z.object({ return_token: z.boolean().optional() }).parse(req.body ?? {});

    const [targetWorkspace] = await app.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, params.id))
      .limit(1);
    if (!targetWorkspace) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Workspace not found' });
    }

    const [membership] = await app.db
      .select()
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, params.id), eq(workspaceMembers.userId, actor.actorId)))
      .limit(1);
    if (!membership) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Not a member of this workspace' });
    }
    if (targetWorkspace.isPersonal && String((membership as any).role) !== 'boss') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Personal workspace is only accessible to its owner' });
    }

    const now = new Date();
    const token = `ws_${randomUUID().replaceAll('-', '')}`;
    await app.db.insert(authTokens).values({
      workspaceId: params.id,
      actorType: actor.actorType,
      actorId: actor.actorId,
      tokenHash: sha256Hex(token),
      scopes: actor.scopes,
      createdAt: now
    });

    reply.setCookie('task_os_token', token, {
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      path: '/',
      maxAge: 30 * 24 * 60 * 60
    });

    const response: any = {
      ok: true,
      actor: {
        workspaceId: params.id,
        actorType: actor.actorType,
        actorId: actor.actorId,
        scopes: actor.scopes,
        role: (membership as any).role ?? 'employee'
      },
      workspace: {
        id: targetWorkspace.id,
        name: targetWorkspace.name
      }
    };

    if (body.return_token) {
      response.token = token;
    }

    return response;
  });

  // Leave a workspace
  app.post('/workspaces/:id/leave', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const params = z.object({ id: z.string().uuid() }).parse(req.params);
    const workspaceId = params.id;

    // Check if user is a member
    const [membership] = await app.db
      .select()
      .from(workspaceMembers)
      .where(and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, actor.actorId)
      ))
      .limit(1);

    if (!membership) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Not a member of this workspace' });
    }

    // Prevent last boss from leaving
    if ((membership as any).role === 'boss') {
      const bosses = await app.db
        .select()
        .from(workspaceMembers)
        .where(and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.role, 'boss')
        ));
      if (bosses.length <= 1) {
        throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Cannot leave workspace as the last boss' });
      }
    }

    await app.db
      .delete(workspaceMembers)
      .where(and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, actor.actorId)
      ));

    return { success: true };
  });

  // Invite a member to workspace (BOSS/Manager only)
  app.post('/workspaces/:id/invite', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');
    requireWorkspaceRoleAtLeast(actor, 'boss');

    const params = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z.object({
      email: z.string().email(),
      displayName: z.string().min(1).max(100).optional(),
      feishuOpenId: z.string().min(1, 'Feishu open_id is required'),
      role: z.enum(['boss', 'employee'])
    }).parse(req.body);

    // Only BOSS can invite as BOSS
    if (body.role === 'boss' && (actor as any).role !== 'boss') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only BOSS can invite as BOSS' });
    }

    const workspaceId = params.id;
    const [workspace] = await app.db
      .select({ id: workspaces.id, isPersonal: workspaces.isPersonal })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);
    if (!workspace) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Workspace not found' });
    }
    if (workspace.isPersonal) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Personal workspace cannot invite members' });
    }
    if (workspaceId !== actor.workspaceId) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Switch to the target workspace before inviting members' });
    }
    const inviteeEmail = body.email.toLowerCase().trim();
    const inviteeDisplayName = typeof body.displayName === 'string' ? body.displayName.trim() || null : null;
    const requestedInviteeFeishuOpenId = body.feishuOpenId.trim();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000); // 7 days
    const token = randomUUID();

    // Check if already a member
    const [existingUser] = await app.db
      .select()
      .from(users)
      .where(eq(users.email, inviteeEmail))
      .limit(1);

    if (existingUser) {
      const [existingMember] = await app.db
        .select()
        .from(workspaceMembers)
        .where(and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.userId, existingUser.id)
        ))
        .limit(1);

      if (existingMember) {
        throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'User is already a member' });
      }
    }

    const existingUserFeishuOpenId =
      existingUser && typeof (existingUser as any).feishuOpenId === 'string'
        ? (existingUser as any).feishuOpenId.trim()
        : '';
    const inviteeFeishuOpenId = existingUserFeishuOpenId || requestedInviteeFeishuOpenId;

    // Check for existing pending invitation
    const [existingInvitation] = await app.db
      .select()
      .from(workspaceInvitations)
      .where(and(
        eq(workspaceInvitations.workspaceId, workspaceId),
        eq(workspaceInvitations.inviteeEmail, inviteeEmail),
        eq(workspaceInvitations.inviteeFeishuOpenId, inviteeFeishuOpenId),
        eq(workspaceInvitations.status, 'pending')
      ))
      .limit(1);

    if (existingInvitation) {
      throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Pending invitation already exists' });
    }

    if (existingUser) {
      if (!existingUserFeishuOpenId) {
        await app.db
          .update(users)
          .set({ feishuOpenId: inviteeFeishuOpenId })
          .where(eq(users.id, existingUser.id));
      }
    }

    // Create invitation
    const [invitation] = await app.db
      .insert(workspaceInvitations)
      .values({
        workspaceId,
        inviterUserId: actor.actorId,
        inviteeEmail,
        inviteeDisplayName,
        inviteeFeishuOpenId,
        role: body.role,
        status: 'pending',
        token,
        expiresAt,
        createdAt: now
      })
      .returning();

    // Create notification for the invitee if user exists
    if (existingUser) {
      const [ws] = await app.db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
      const [inviter] = await app.db.select().from(users).where(eq(users.id, actor.actorId)).limit(1);

      try {
        await upsertNotificationByDedupeKey({
          tx: app.db,
          workspaceId: SYSTEM_WORKSPACE_ID,
          userId: existingUser.id,
          type: 'workspace.invitation',
          resourceType: 'workspace_invitation',
          resourceId: invitation.id,
          dedupeKey: `workspace.invitation:${invitation.id}:${existingUser.id}`,
          payload: {
            invitationId: invitation.id,
            workspaceId,
            workspaceName: ws?.name,
            role: body.role,
            inviterId: actor.actorId,
            inviterName: inviter?.displayName
          },
          deliveredAt: now
        });
      } catch (err) {
        req.log.warn({ err, invitationId: invitation.id, existingUserId: existingUser.id }, 'Failed to create workspace invitation notification');
      }
    }

    return {
      invitation: {
        id: invitation.id,
        email: inviteeEmail,
        displayName: inviteeDisplayName,
        feishuOpenId: inviteeFeishuOpenId,
        role: body.role,
        expiresAt
      }
    };
  });

  // Get pending invitations for workspace (BOSS only)
  app.get('/workspaces/:id/invitations', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');
    requireWorkspaceRoleAtLeast(actor, 'boss');

    const params = z.object({ id: z.string().uuid() }).parse(req.params);
    if (params.id !== actor.workspaceId) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Switch to the target workspace before viewing invitations' });
    }
    const [workspace] = await app.db
      .select({ isPersonal: workspaces.isPersonal })
      .from(workspaces)
      .where(eq(workspaces.id, params.id))
      .limit(1);
    if (workspace?.isPersonal) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Personal workspace does not support invitations' });
    }

    const invitations = await app.db
      .select({ invitation: workspaceInvitations, inviter: users })
      .from(workspaceInvitations)
      .innerJoin(users, eq(workspaceInvitations.inviterUserId, users.id))
      .where(and(
        eq(workspaceInvitations.workspaceId, params.id),
        eq(workspaceInvitations.status, 'pending'),
        gte(workspaceInvitations.expiresAt, new Date())
      ))
      .orderBy(desc(workspaceInvitations.createdAt));

    return {
      invitations: invitations.map((r: any) => ({
        id: r.invitation.id,
        email: r.invitation.inviteeEmail,
        displayName: r.invitation.inviteeDisplayName ?? null,
        feishuOpenId: r.invitation.inviteeFeishuOpenId,
        role: r.invitation.role,
        status: r.invitation.status,
        inviter: { id: r.inviter.id, displayName: r.inviter.displayName },
        createdAt: r.invitation.createdAt,
        expiresAt: r.invitation.expiresAt
      }))
    };
  });

  // Get my invitations
  app.get('/me/invitations', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    // Get user's email
    const [user] = await app.db
      .select()
      .from(users)
      .where(eq(users.id, actor.actorId))
      .limit(1);

    if (!user) {
      return { invitations: [] };
    }

    const invitations = await app.db
      .select({ invitation: workspaceInvitations, workspace: workspaces, inviter: users })
      .from(workspaceInvitations)
      .innerJoin(workspaces, eq(workspaceInvitations.workspaceId, workspaces.id))
      .innerJoin(users, eq(workspaceInvitations.inviterUserId, users.id))
      .where(and(
        eq(workspaces.isPersonal, false),
        eq(workspaceInvitations.inviteeEmail, user.email),
        eq(workspaceInvitations.status, 'pending'),
        gte(workspaceInvitations.expiresAt, new Date())
      ))
      .orderBy(desc(workspaceInvitations.createdAt));

    return {
      invitations: invitations.map((r: any) => ({
        id: r.invitation.id,
        workspace: { id: r.workspace.id, name: r.workspace.name },
        displayName: r.invitation.inviteeDisplayName ?? null,
        role: r.invitation.role,
        feishuOpenId: r.invitation.inviteeFeishuOpenId,
        inviter: { id: r.inviter.id, displayName: r.inviter.displayName },
        createdAt: r.invitation.createdAt,
        expiresAt: r.invitation.expiresAt
      }))
    };
  });

  // Accept invitation
  app.post('/invitations/:id/accept', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const params = z.object({ id: z.string().uuid() }).parse(req.params);
    const now = new Date();

    const [invitation] = await app.db
      .select()
      .from(workspaceInvitations)
      .where(eq(workspaceInvitations.id, params.id))
      .limit(1);

    if (!invitation) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Invitation not found' });
    }
    const [workspace] = await app.db
      .select({ isPersonal: workspaces.isPersonal })
      .from(workspaces)
      .where(eq(workspaces.id, (invitation as any).workspaceId))
      .limit(1);
    if (workspace?.isPersonal) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Personal workspace invitation is not allowed' });
    }

    // Verify user's email matches invitation
    const [user] = await app.db
      .select()
      .from(users)
      .where(eq(users.id, actor.actorId))
      .limit(1);

    if (!user || user.email !== (invitation as any).inviteeEmail) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'This invitation is not for you' });
    }

    const invitationFeishuOpenId = typeof (invitation as any).inviteeFeishuOpenId === 'string' ? (invitation as any).inviteeFeishuOpenId.trim() : '';
    const userFeishuOpenId = typeof (user as any).feishuOpenId === 'string' ? (user as any).feishuOpenId.trim() : '';
    if (!userFeishuOpenId && invitationFeishuOpenId) {
      await app.db
        .update(users)
        .set({ feishuOpenId: invitationFeishuOpenId })
        .where(eq(users.id, actor.actorId));
    }

    if ((invitation as any).status !== 'pending') {
      throw new ApiError({ code: 'BAD_REQUEST', statusCode: 400, message: 'Invitation already processed' });
    }

    if ((invitation as any).expiresAt < now) {
      throw new ApiError({ code: 'BAD_REQUEST', statusCode: 400, message: 'Invitation has expired' });
    }

    // Add user to workspace
    await app.db.insert(workspaceMembers).values({
      workspaceId: (invitation as any).workspaceId,
      userId: actor.actorId,
      displayName: (invitation as any).inviteeDisplayName ?? null,
      role: (invitation as any).role,
      createdAt: now
    });

    // Update invitation status
    await app.db
      .update(workspaceInvitations)
      .set({ status: 'accepted', respondedAt: now })
      .where(eq(workspaceInvitations.id, params.id));

    return { success: true, workspaceId: (invitation as any).workspaceId };
  });

  // Decline invitation
  app.post('/invitations/:id/decline', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const params = z.object({ id: z.string().uuid() }).parse(req.params);
    const now = new Date();

    const [invitation] = await app.db
      .select()
      .from(workspaceInvitations)
      .where(eq(workspaceInvitations.id, params.id))
      .limit(1);

    if (!invitation) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Invitation not found' });
    }

    // Verify user's email matches invitation
    const [user] = await app.db
      .select()
      .from(users)
      .where(eq(users.id, actor.actorId))
      .limit(1);

    if (!user || user.email !== (invitation as any).inviteeEmail) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'This invitation is not for you' });
    }

    const invitationFeishuOpenId = typeof (invitation as any).inviteeFeishuOpenId === 'string' ? (invitation as any).inviteeFeishuOpenId.trim() : '';
    const userFeishuOpenId = typeof (user as any).feishuOpenId === 'string' ? (user as any).feishuOpenId.trim() : '';
    if (!userFeishuOpenId && invitationFeishuOpenId) {
      await app.db
        .update(users)
        .set({ feishuOpenId: invitationFeishuOpenId })
        .where(eq(users.id, actor.actorId));
    }

    if ((invitation as any).status !== 'pending') {
      throw new ApiError({ code: 'BAD_REQUEST', statusCode: 400, message: 'Invitation already processed' });
    }

    // Update invitation status
    await app.db
      .update(workspaceInvitations)
      .set({ status: 'declined', respondedAt: now })
      .where(eq(workspaceInvitations.id, params.id));

    return { success: true };
  });

  app.get('/workspace/members', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');
    requireWorkspaceRoleAtLeast(actor, 'employee');

    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(500).optional().default(200)
      })
      .parse(req.query);

    const rows = await app.db
      .select({ member: workspaceMembers, user: users })
      .from(workspaceMembers)
      .innerJoin(users, eq(workspaceMembers.userId, users.id))
      .where(eq(workspaceMembers.workspaceId, actor.workspaceId))
      .orderBy(desc(workspaceMembers.createdAt))
      .limit(q.limit);

    return {
      members: rows.map((r: any) => ({
        displayName: r.member.displayName ?? null,
        user: { id: r.user.id, email: r.user.email, displayName: r.user.displayName, feishuOpenId: r.user.feishuOpenId ?? null },
        role: r.member.role,
        createdAt: r.member.createdAt
      }))
    };
  });

  app.get('/export/ics', async (req, reply) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        list_id: z.string().uuid().optional(),
        include_completed: z.coerce.boolean().optional().default(true),
        limit: z.coerce.number().int().min(1).max(2000).optional().default(1000)
      })
      .parse(req.query);

    const whereParts: any[] = [eq(tasks.workspaceId, actor.workspaceId), isNull(tasks.deletedAt)];
    if (q.list_id) whereParts.push(eq(tasks.listId, q.list_id));
    if (!q.include_completed) whereParts.push(or(eq(tasks.status, 'todo'), eq(tasks.status, 'doing'), eq(tasks.status, 'canceled'))!);

    const rows = await app.db
      .select()
      .from(tasks)
      .where(and(...whereParts))
      .orderBy(desc(tasks.updatedAt))
      .limit(q.limit);

    const lines: string[] = [];
    lines.push('BEGIN:VCALENDAR');
    lines.push('VERSION:2.0');
    lines.push('PRODID:-//Task OS//EN');
    lines.push('CALSCALE:GREGORIAN');
    lines.push('METHOD:PUBLISH');

    for (const t of rows as any[]) {
      // Skip drafts in export by default (even if include_completed=true).
      if (t.status === 'draft') continue;

      lines.push('BEGIN:VTODO');
      lines.push(`UID:${t.id}`);
      lines.push(`DTSTAMP:${icsDateUtc(new Date(t.updatedAt ?? t.createdAt ?? Date.now()))}`);
      lines.push(`SUMMARY:${icsEscapeText(String(t.title ?? ''))}`);
      if (t.description) lines.push(`DESCRIPTION:${icsEscapeText(String(t.description))}`);

      const status = String(t.status ?? 'todo');
      if (status === 'done') lines.push('STATUS:COMPLETED');
      else if (status === 'doing') lines.push('STATUS:IN-PROCESS');
      else if (status === 'canceled') lines.push('STATUS:CANCELLED');
      else lines.push('STATUS:NEEDS-ACTION');

      if (t.startAt) lines.push(`DTSTART:${icsDateUtc(new Date(t.startAt))}`);
      if (t.dueAt) lines.push(`DUE:${icsDateUtc(new Date(t.dueAt))}`);
      if (t.rrule) lines.push(`RRULE:${String(t.rrule)}`);
      if (t.rruleTzid) lines.push(`X-TASKOS-RRULE-TZID:${icsEscapeText(String(t.rruleTzid))}`);

      const tags = Array.isArray(t.tags) ? t.tags : [];
      if (tags.length) lines.push(`CATEGORIES:${tags.map((x: any) => icsEscapeText(String(x))).join(',')}`);

      // RFC5545 PRIORITY is 1..9 (1 is highest). We store priority as int; keep a best-effort mapping.
      const p = Number(t.priority ?? 0);
      if (Number.isFinite(p) && p > 0) lines.push(`PRIORITY:${Math.max(1, Math.min(9, p))}`);

      lines.push('END:VTODO');
    }

    lines.push('END:VCALENDAR');

    reply.header('content-type', 'text/calendar; charset=utf-8');
    return lines.join('\r\n') + '\r\n';
  });

  // --- CalDAV Gateway (VTODO compatibility surface) ---
  // NOTE: This is a minimal gateway for third-party CalDAV clients. Internal model remains the source of truth.
  // All writes are attributed to actorType=integration and go through the ChangeSet pipeline.
  app.get('/.well-known/caldav', async (_req, reply) => {
    reply.redirect('/caldav/', 308);
  });

  app.get('/caldav', async (_req, reply) => {
    reply.redirect('/caldav/', 308);
  });

  app.options('/caldav/', async (_req, reply) => {
    reply
      .header('dav', '1, 2, calendar-access')
      .header('ms-author-via', 'DAV')
      .header('allow', 'OPTIONS, PROPFIND')
      .status(200);
    return '';
  });

  app.options('/caldav/tasks/', async (_req, reply) => {
    reply
      .header('dav', '1, 2, calendar-access')
      .header('ms-author-via', 'DAV')
      .header('allow', 'OPTIONS, PROPFIND, REPORT, GET, PUT, DELETE')
      .status(200);
    return '';
  });

  app.options('/caldav/tasks', async (_req, reply) => {
    reply.redirect('/caldav/tasks/', 308);
  });

  app.get('/caldav/tasks', async (_req, reply) => {
    reply.redirect('/caldav/tasks/', 308);
  });

  // Root discovery: expose a single "tasks" collection.
  (app as any).route({
    method: 'PROPFIND',
    url: '/caldav/',
    handler: async (req: any, reply: any) => {
      const rawActor = await requireActor(app.db, req);
      const actor = caldavActorFrom(rawActor);
      requireScope(actor, 'read');

      const depth = String(req.headers?.depth ?? '0').trim();
      const includeChildren = depth !== '0';

      const base = '/caldav/';
      const tasksHref = '/caldav/tasks/';
      const principalHref = '/caldav/principal/';

      const responses: string[] = [];
      responses.push(
        `<D:response><D:href>${xmlEscape(base)}</D:href><D:propstat><D:prop>` +
        `<D:resourcetype><D:collection/></D:resourcetype>` +
        `<D:current-user-principal><D:href>${xmlEscape(principalHref)}</D:href></D:current-user-principal>` +
        `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
      );

      if (includeChildren) {
        responses.push(
          `<D:response><D:href>${xmlEscape(principalHref)}</D:href><D:propstat><D:prop>` +
          `<D:resourcetype><D:principal/></D:resourcetype>` +
          `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
        );
        responses.push(
          `<D:response><D:href>${xmlEscape(tasksHref)}</D:href><D:propstat><D:prop>` +
          `<D:resourcetype><D:collection/></D:resourcetype>` +
          `<D:displayname>Tasks</D:displayname>` +
          `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
        );
      }

      const xml =
        `<?xml version="1.0" encoding="utf-8"?>` +
        `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">` +
        responses.join('') +
        `</D:multistatus>`;

      reply
        .status(207)
        .header('content-type', 'application/xml; charset=utf-8')
        .header('dav', '1, 2, calendar-access')
        .send(xml);
    }
  });

  // Principal (minimal): advertises the calendar home set.
  (app as any).route({
    method: 'PROPFIND',
    url: '/caldav/principal/',
    handler: async (req: any, reply: any) => {
      const rawActor = await requireActor(app.db, req);
      const actor = caldavActorFrom(rawActor);
      requireScope(actor, 'read');

      const href = '/caldav/principal/';
      const home = '/caldav/tasks/';

      const xml =
        `<?xml version="1.0" encoding="utf-8"?>` +
        `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">` +
        `<D:response><D:href>${xmlEscape(href)}</D:href><D:propstat><D:prop>` +
        `<D:resourcetype><D:principal/></D:resourcetype>` +
        `<D:displayname>${xmlEscape(`Workspace ${actor.workspaceId}`)}</D:displayname>` +
        `<C:calendar-home-set><D:href>${xmlEscape(home)}</D:href></C:calendar-home-set>` +
        `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>` +
        `</D:multistatus>`;

      reply
        .status(207)
        .header('content-type', 'application/xml; charset=utf-8')
        .header('dav', '1, 2, calendar-access')
        .send(xml);
    }
  });

  // Collection listing: return VTODO resources with ETags.
  for (const method of ['PROPFIND', 'REPORT']) {
    (app as any).route({
      method,
      url: '/caldav/tasks/',
      handler: async (req: any, reply: any) => {
        const rawActor = await requireActor(app.db, req);
        const actor = caldavActorFrom(rawActor);
        requireScope(actor, 'read');

        const depth = String(req.headers?.depth ?? '1').trim();
        const includeChildren = depth !== '0';

        const isReport = String(req.method ?? '').toUpperCase() === 'REPORT';
        const rawBody = typeof req.body === 'string'
          ? req.body
          : Buffer.isBuffer(req.body)
              ? req.body.toString('utf8')
              : req.body == null
                  ? ''
                  : String(req.body);

        // Extract hrefs for calendar-multiget (best-effort; regex-based parsing to avoid extra deps in MVP).
        const requestedHrefs: string[] = [];
        if (isReport && rawBody) {
          const re = /<\s*(?:[A-Za-z0-9]+:)?href\s*>\s*([^<]+)\s*<\s*\/\s*(?:[A-Za-z0-9]+:)?href\s*>/gi;
          for (let m = re.exec(rawBody); m; m = re.exec(rawBody)) {
            const v = String(m[1] ?? '').trim();
            if (v) requestedHrefs.push(v);
          }
        }

        const wantCalendarData = isReport && /calendar-(?:multiget|query)/i.test(rawBody);

        // If this is a multiget and hrefs were provided, limit results to the requested hrefs.
        // Otherwise, list all tasks (Depth:1 or REPORT query).
        const requestedUids = requestedHrefs
          .map((h) => {
            try {
              const u = new URL(h, 'http://localhost');
              const p = u.pathname;
              const m = p.match(/\/caldav\/tasks\/([^/]+)\.ics$/);
              return m ? decodeURIComponent(m[1]!) : null;
            } catch {
              const m = String(h).match(/\/caldav\/tasks\/([^/]+)\.ics$/);
              return m ? decodeURIComponent(m[1]!) : null;
            }
          })
          .filter(Boolean) as string[];

        const shouldQuery = includeChildren || isReport;

	      const rows = shouldQuery
	        ? await app.db
	            .select({
                id: tasks.id,
                title: tasks.title,
                description: tasks.description,
                status: tasks.status,
                startAt: tasks.startAt,
                dueAt: tasks.dueAt,
                rrule: tasks.rrule,
                rruleTzid: tasks.rruleTzid,
                tags: tasks.tags,
                priority: tasks.priority,
                updatedAt: tasks.updatedAt,
                createdAt: tasks.createdAt,
                version: tasks.version,
                sourceType: tasks.sourceType,
                sourceRef: tasks.sourceRef
	            })
	            .from(tasks)
	            .where(
	              and(
	                eq(tasks.workspaceId, actor.workspaceId),
	                isNull(tasks.deletedAt),
	                ne(tasks.status, 'draft'),
	                (actor.actorType === 'human' || actor.actorType === 'integration') && !actorIsAdminOrOwner(actor)
	                  ? sql`(
	                      ${tasks.listId} is null
	                      or exists (
	                        select 1 from lists l
	                        where l.workspace_id = ${actor.workspaceId}
	                          and l.id = ${tasks.listId}
	                          and l.access = 'workspace'
	                      )
	                      or exists (
	                        select 1 from list_members lm
	                        where lm.workspace_id = ${actor.workspaceId}
	                          and lm.list_id = ${tasks.listId}
	                          and lm.user_id = ${actor.actorId}
	                      )
	                    )`
	                  : sql`true`
	              )
	            )
	            .orderBy(desc(tasks.updatedAt))
	            .limit(2000)
	        : [];

        const baseHref = '/caldav/tasks/';
        const responses: string[] = [];
        responses.push(
          `<D:response><D:href>${xmlEscape(baseHref)}</D:href><D:propstat><D:prop>` +
          `<D:resourcetype><D:collection/><C:calendar/></D:resourcetype>` +
          `<D:displayname>Tasks</D:displayname>` +
          `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
        );

        for (const t of rows as any[]) {
          const uid = caldavUidForTaskRow(t);
          if (requestedUids.length && !requestedUids.includes(uid)) continue;

          const href = `${baseHref}${encodeURIComponent(uid)}.ics`;
          const etag = taskEtag(t);
          const title = String(t.title ?? '');
          const calData = wantCalendarData ? renderVtodoForTask(t, uid) : null;

          responses.push(
            `<D:response><D:href>${xmlEscape(href)}</D:href><D:propstat><D:prop>` +
            `<D:getetag>${xmlEscape(etag)}</D:getetag>` +
            `<D:getcontenttype>text/calendar; component=VTODO</D:getcontenttype>` +
            (calData ? `<C:calendar-data>${xmlEscape(calData)}</C:calendar-data>` : '') +
            (title ? `<D:displayname>${xmlEscape(title)}</D:displayname>` : '') +
            `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
          );
        }

        const xml =
          `<?xml version="1.0" encoding="utf-8"?>` +
          `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">` +
          responses.join('') +
          `</D:multistatus>`;

        reply
          .status(207)
          .header('content-type', 'application/xml; charset=utf-8')
          .header('dav', '1, 2, calendar-access')
          .send(xml);
      }
    });

    (app as any).route({
      method,
      url: '/caldav/tasks',
      handler: async (req: any, reply: any) => {
        reply.redirect(308, '/caldav/tasks/');
      }
    });
  }

  async function findTaskByCaldavUid(actor: Actor, uid: string) {
    const rowsByRef = await app.db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.workspaceId, actor.workspaceId),
          eq(tasks.sourceType, 'integration'),
          eq(tasks.sourceRef, uid)
        )
      )
      .limit(1);
    if (rowsByRef[0]) {
      const t = rowsByRef[0] as any;
      const access = await listAccessForActor(app.db, actor, t.listId ?? null);
      return access === 'none' ? null : t;
    }

    if (z.string().uuid().safeParse(uid).success) {
      const rowsById = await app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.id, uid)))
        .limit(1);
      if (rowsById[0]) {
        const t = rowsById[0] as any;
        const access = await listAccessForActor(app.db, actor, t.listId ?? null);
        return access === 'none' ? null : t;
      }
    }

    return null;
  }

  app.get('/caldav/tasks/:uid.ics', async (req, reply) => {
    const rawActor = await requireActor(app.db, req);
    const actor = caldavActorFrom(rawActor);
    requireScope(actor, 'read');

    const p = z.object({ uid: z.string().min(1) }).parse(req.params);
    const uid = p.uid;

    const task = await findTaskByCaldavUid(actor, uid);
    if (!task || task.deletedAt || task.status === 'draft') {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'VTODO not found' });
    }

    const etag = taskEtag(task);
    reply.header('content-type', 'text/calendar; charset=utf-8');
    reply.header('etag', etag);
    return renderVtodoForTask(task, uid);
  });

  (app as any).route({
    method: 'PROPFIND',
    url: '/caldav/tasks/:uid.ics',
    handler: async (req: any, reply: any) => {
      const rawActor = await requireActor(app.db, req);
      const actor = caldavActorFrom(rawActor);
      requireScope(actor, 'read');

      const p = z.object({ uid: z.string().min(1) }).parse(req.params);
      const uid = p.uid;

      const task = await findTaskByCaldavUid(actor, uid);
      if (!task || task.deletedAt || task.status === 'draft') {
        throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'VTODO not found' });
      }

      const href = `/caldav/tasks/${encodeURIComponent(uid)}.ics`;
      const etag = taskEtag(task);

      const xml =
        `<?xml version="1.0" encoding="utf-8"?>` +
        `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">` +
        `<D:response><D:href>${xmlEscape(href)}</D:href><D:propstat><D:prop>` +
        `<D:getetag>${xmlEscape(etag)}</D:getetag>` +
        `<D:getcontenttype>text/calendar; component=VTODO</D:getcontenttype>` +
        `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>` +
        `</D:multistatus>`;

      reply
        .status(207)
        .header('content-type', 'application/xml; charset=utf-8')
        .header('dav', '1, 2, calendar-access')
        .send(xml);
    }
  });

  app.put('/caldav/tasks/:uid.ics', async (req: any, reply) => {
    const rawActor = await requireActor(app.db, req);
    const actor = caldavActorFrom(rawActor);
    requireScope(actor, 'write');

    const p = z.object({ uid: z.string().min(1) }).parse(req.params);
    const uid = p.uid;

    const ics = typeof req.body === 'string'
      ? req.body
      : Buffer.isBuffer(req.body)
          ? req.body.toString('utf8')
          : typeof req.body === 'undefined' || req.body === null
              ? ''
              : String(req.body);

    const parsed = parseVtodosFromIcs(ics);
    if (parsed.length === 0) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'No VTODO entries found in ICS payload' });
    }

    const v = parsed[0]!;
    if (String(v.uid ?? '').trim() !== uid) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'VTODO UID does not match resource path' });
    }

    const existingTask = await findTaskByCaldavUid(actor, uid);
    if (existingTask?.deletedAt) {
      throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'VTODO is deleted (restore not supported via CalDAV in MVP)' });
    }

    if (existingTask) {
      const etag = taskEtag(existingTask);
      const inm = String(req.headers['if-none-match'] ?? '').trim();
      if (inm) {
        const tags = normalizeEtagsHeaderValue(inm);
        if (tags.includes('*')) {
          throw new ApiError({ code: 'PRECONDITION_FAILED', statusCode: 412, message: 'If-None-Match precondition failed' });
        }
      }
      const chk = ifMatchAllowsUpdate({ ifMatch: req.headers['if-match'], currentEtag: etag });
      if (!chk.ok) {
        if (chk.reason === 'missing') {
          throw new ApiError({ code: 'PRECONDITION_REQUIRED', statusCode: 428, message: 'If-Match is required for updates' });
        }
        throw new ApiError({ code: 'PRECONDITION_FAILED', statusCode: 412, message: 'ETag mismatch' });
      }
    } else {
      const chk = ifNoneMatchAllowsCreate({ ifNoneMatch: req.headers['if-none-match'], exists: false });
      if (!chk.ok) {
        throw new ApiError({ code: 'PRECONDITION_FAILED', statusCode: 412, message: 'Resource already exists' });
      }
    }

    const title = String(v.summary ?? '').trim() || '(untitled)';
    const description = typeof v.description === 'string' ? v.description : undefined;

    const statusRaw = String(v.status ?? '').toUpperCase().trim();
    let status: 'todo' | 'doing' | 'done' | 'canceled' | undefined;
    if (statusRaw === 'COMPLETED') status = 'done';
    else if (statusRaw === 'IN-PROCESS') status = 'doing';
    else if (statusRaw === 'CANCELLED' || statusRaw === 'CANCELED') status = 'canceled';
    else if (statusRaw === 'NEEDS-ACTION') status = 'todo';

    const startAt = v.dtstart ? parseIcsDateToIsoUtc(v.dtstart) : null;
    const dueAt = v.due ? parseIcsDateToIsoUtc(v.due) : null;

    const tags = Array.isArray(v.categories)
      ? Array.from(new Set(v.categories.map((x) => String(x).trim()).filter(Boolean))).sort()
      : null;

    const pRaw = Number(v.priority ?? 0);
    const priority = Number.isFinite(pRaw) ? Math.max(0, Math.min(9, pRaw)) : 0;

    const rrule = v.rrule ? String(v.rrule).trim() : null;
    const rruleTzid = v.rruleTzid ? String(v.rruleTzid).trim() : null;

    const operations: Operation[] = [];

    if (!existingTask) {
      const [inbox] = await app.db
        .select()
        .from(lists)
        .where(and(eq(lists.workspaceId, actor.workspaceId), eq(lists.name, 'Inbox')))
        .limit(1);
      const listId =
        inbox?.id ??
        (
          await app.db
            .select()
            .from(lists)
            .where(eq(lists.workspaceId, actor.workspaceId))
            .orderBy(lists.sortOrder, lists.createdAt)
            .limit(1)
        )[0]?.id ??
        null;

      operations.push({
        type: 'task.create',
        task: {
          id: z.string().uuid().safeParse(uid).success ? uid : undefined,
          listId,
          title,
          description,
          status: status ?? 'todo',
          priority,
          tags: tags ?? [],
          sourceType: 'integration',
          sourceRef: uid,
          startAt,
          dueAt,
          rrule,
          rruleTzid
        }
      });
    } else {
      const patch: any = {};
      if (existingTask.title !== title) patch.title = title;
      if (typeof description === 'string' && existingTask.description !== description) patch.description = description;
      if (status && existingTask.status !== status) patch.status = status;
      if (Number(existingTask.priority ?? 0) !== priority) patch.priority = priority;

      if (tags) {
        const existingTags = Array.isArray(existingTask.tags) ? existingTask.tags : [];
        if (JSON.stringify(existingTags) !== JSON.stringify(tags)) patch.tags = tags;
      }

      const existingStartIso = existingTask.startAt ? new Date(existingTask.startAt).toISOString() : null;
      const existingDueIso = existingTask.dueAt ? new Date(existingTask.dueAt).toISOString() : null;
      if (startAt && existingStartIso !== startAt) patch.startAt = startAt;
      if (dueAt && existingDueIso !== dueAt) patch.dueAt = dueAt;
      if (rrule !== null && String(existingTask.rrule ?? null) !== rrule) patch.rrule = rrule;
      if (rruleTzid !== null && String(existingTask.rruleTzid ?? null) !== rruleTzid) patch.rruleTzid = rruleTzid;

      if (Object.keys(patch).length > 0) {
        operations.push({
          type: 'task.update',
          taskId: existingTask.id,
          patch,
          expectedVersion: existingTask.version ?? undefined
        } as any);
      }
    }

    // No-op update: return current representation.
    if (operations.length === 0) {
      const t = existingTask!;
      reply.status(204).header('etag', taskEtag(t));
      return '';
    }

    await authorizeOperationsForActor(app.db, actor, operations);

    const computedDiff = await computeDiff({
      db: app.db,
      workspaceId: actor.workspaceId,
      operations
    });

    const policy = decidePolicy({ actorType: actor.actorType, actorId: actor.actorId, actorScopes: actor.scopes, actorRole: (actor as any).role ?? null, operations });
    if (policy.decision === 'DENY') {
      throw new ApiError({ code: 'POLICY_DENIED', statusCode: 403, message: policy.reason, details: { policy } });
    }

    // Idempotency per (uid, content, version) to avoid duplicate ChangeSets on client retries.
    const idem = `caldav_put:${uid}:${sha256Hex(ics).slice(0, 16)}:${existingTask ? String(existingTask.version ?? 0) : 'new'}`;

    const existingCs = await app.db
      .select()
      .from(changesets)
      .where(
        and(
          eq(changesets.workspaceId, actor.workspaceId),
          eq(changesets.actorType, actor.actorType),
          eq(changesets.actorId, actor.actorId),
          eq(changesets.idempotencyKey, idem)
        )
      )
      .limit(1);

    let cs: any = existingCs[0] ?? null;
    if (!cs) {
      cs = await app.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(changesets)
          .values({
            workspaceId: actor.workspaceId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentRunId: null,
            idempotencyKey: idem,
            operations,
            computedDiff,
            riskScore: policy.riskScore,
            policyDecision: policy.decision,
            policyReason: `CalDAV PUT (${uid}): ${policy.reason}`,
            status: policy.decision === 'REQUIRE_APPROVAL' ? 'requires_approval' : 'proposed'
          })
          .returning();

        if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create changeset' });

        if (policy.decision === 'REQUIRE_APPROVAL') {
          const appr = await createApprovalRowForChangeset({ tx, workspaceId: actor.workspaceId, changesetId: row.id, actor });

          await tx.insert(outboxEvents).values({
            workspaceId: actor.workspaceId,
            eventType: 'approval.created',
            aggregateType: 'approval',
            aggregateId: appr.id,
            payload: { approval_id: appr.id, changeset_id: row.id, actor }
          });

          const settings = await loadWorkspaceNotificationSettingsRow(tx, actor.workspaceId);
          if ((settings as any).approvalsEnabled) {
            const notif = await upsertNotificationByDedupeKey({
              tx,
              workspaceId: actor.workspaceId,
              type: 'approval',
              resourceType: 'approval',
              resourceId: appr.id,
              dedupeKey: `approval.created:${appr.id}`,
              payload: { approval_id: appr.id, changeset_id: row.id }
            });
            if (notif) await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
          }
        }

        await tx.insert(outboxEvents).values({
          workspaceId: actor.workspaceId,
          eventType: 'changeset.proposed',
          aggregateType: 'changeset',
          aggregateId: row.id,
          payload: { changeset: row, actor }
        });

        return row;
      });
    }

    if (cs.status === 'requires_approval' || cs.policyDecision === 'REQUIRE_APPROVAL') {
      const appr = (
        await app.db
          .select()
          .from(approvals)
          .where(and(eq(approvals.workspaceId, actor.workspaceId), eq(approvals.changesetId, cs.id)))
          .limit(1)
      )[0];

      throw new ApiError({
        code: 'REQUIRES_APPROVAL',
        statusCode: 409,
        message: 'ChangeSet requires approval',
        details: { changeset_id: cs.id, approval_id: appr?.id ?? null }
      });
    }

    // Apply immediately when allowed, so CalDAV clients see the write as completed.
    await applyChangesetCore({ db: app.db, actor, requestId: req.id, changesetId: cs.id });

    // Fetch latest task for ETag.
    const updatedTask = await findTaskByCaldavUid(actor, uid);
    if (!updatedTask) {
      throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to read updated task' });
    }

    reply
      .header('etag', taskEtag(updatedTask))
      .status(existingTask ? 204 : 201);
    return existingTask ? '' : renderVtodoForTask(updatedTask, uid);
  });

  app.delete('/caldav/tasks/:uid.ics', async (req: any, reply) => {
    const rawActor = await requireActor(app.db, req);
    const actor = caldavActorFrom(rawActor);
    requireScope(actor, 'write');

    const p = z.object({ uid: z.string().min(1) }).parse(req.params);
    const uid = p.uid;

    const task = await findTaskByCaldavUid(actor, uid);
    if (!task || task.deletedAt || task.status === 'draft') {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'VTODO not found' });
    }

    const etag = taskEtag(task);
    const chk = ifMatchAllowsUpdate({ ifMatch: req.headers['if-match'], currentEtag: etag });
    if (!chk.ok) {
      if (chk.reason === 'missing') {
        throw new ApiError({ code: 'PRECONDITION_REQUIRED', statusCode: 428, message: 'If-Match is required for deletes' });
      }
      throw new ApiError({ code: 'PRECONDITION_FAILED', statusCode: 412, message: 'ETag mismatch' });
    }

    const operations: Operation[] = [{ type: 'task.soft_delete', taskId: task.id, expectedVersion: task.version ?? undefined } as any];

    await authorizeOperationsForActor(app.db, actor, operations);

    const computedDiff = await computeDiff({
      db: app.db,
      workspaceId: actor.workspaceId,
      operations
    });

    const policy = decidePolicy({ actorType: actor.actorType, actorId: actor.actorId, actorScopes: actor.scopes, actorRole: (actor as any).role ?? null, operations });
    if (policy.decision === 'DENY') {
      throw new ApiError({ code: 'POLICY_DENIED', statusCode: 403, message: policy.reason, details: { policy } });
    }

    const idem = `caldav_delete:${uid}:v${String(task.version ?? 0)}`;
    const existingCs = await app.db
      .select()
      .from(changesets)
      .where(
        and(
          eq(changesets.workspaceId, actor.workspaceId),
          eq(changesets.actorType, actor.actorType),
          eq(changesets.actorId, actor.actorId),
          eq(changesets.idempotencyKey, idem)
        )
      )
      .limit(1);

    const cs = existingCs[0]
      ? existingCs[0]
      : await app.db.transaction(async (tx) => {
          const [row] = await tx
            .insert(changesets)
            .values({
              workspaceId: actor.workspaceId,
              actorType: actor.actorType,
              actorId: actor.actorId,
              agentRunId: null,
              idempotencyKey: idem,
              operations,
              computedDiff,
              riskScore: policy.riskScore,
              policyDecision: policy.decision,
              policyReason: `CalDAV DELETE (${uid}): ${policy.reason}`,
              status: policy.decision === 'REQUIRE_APPROVAL' ? 'requires_approval' : 'proposed'
            })
            .returning();

          if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create changeset' });

          if (policy.decision === 'REQUIRE_APPROVAL') {
            const appr = await createApprovalRowForChangeset({ tx, workspaceId: actor.workspaceId, changesetId: row.id, actor });

            await tx.insert(outboxEvents).values({
              workspaceId: actor.workspaceId,
              eventType: 'approval.created',
              aggregateType: 'approval',
              aggregateId: appr.id,
              payload: { approval_id: appr.id, changeset_id: row.id, actor }
            });

            const settings = await loadWorkspaceNotificationSettingsRow(tx, actor.workspaceId);
            if ((settings as any).approvalsEnabled) {
              const notif = await upsertNotificationByDedupeKey({
                tx,
                workspaceId: actor.workspaceId,
                type: 'approval',
                resourceType: 'approval',
                resourceId: appr.id,
                dedupeKey: `approval.created:${appr.id}`,
                payload: { approval_id: appr.id, changeset_id: row.id }
              });
              if (notif) await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
            }
          }

          await tx.insert(outboxEvents).values({
            workspaceId: actor.workspaceId,
            eventType: 'changeset.proposed',
            aggregateType: 'changeset',
            aggregateId: row.id,
            payload: { changeset: row, actor }
          });

          return row;
        });

    if (cs.status === 'requires_approval' || cs.policyDecision === 'REQUIRE_APPROVAL') {
      const appr = (
        await app.db
          .select()
          .from(approvals)
          .where(and(eq(approvals.workspaceId, actor.workspaceId), eq(approvals.changesetId, cs.id)))
          .limit(1)
      )[0];

      throw new ApiError({
        code: 'REQUIRES_APPROVAL',
        statusCode: 409,
        message: 'Delete requires approval',
        details: { changeset_id: cs.id, approval_id: appr?.id ?? null }
      });
    }

    await applyChangesetCore({ db: app.db, actor, requestId: req.id, changesetId: cs.id });
    reply.status(204);
    return '';
  });

  // Full-fidelity JSON backup export. This is NOT the CalDAV compatibility surface; it is meant
  // to preserve internal model details (audit references, workflow entities, etc.).
  app.get('/export/json', async (req, reply) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        include_deleted: z.coerce.boolean().optional().default(true),
        include_drafts: z.coerce.boolean().optional().default(true),
        include_audit: z.coerce.boolean().optional().default(true),
        include_changesets: z.coerce.boolean().optional().default(true),
        include_approvals: z.coerce.boolean().optional().default(true),
        include_agent_runs: z.coerce.boolean().optional().default(true),
        include_outbox: z.coerce.boolean().optional().default(false),
        include_notifications: z.coerce.boolean().optional().default(true),
        include_reminders: z.coerce.boolean().optional().default(true),
        include_time_blocks: z.coerce.boolean().optional().default(true)
      })
      .parse(req.query);

    const listRows = await app.db
      .select()
      .from(lists)
      .where(eq(lists.workspaceId, actor.workspaceId))
      .orderBy(lists.sortOrder, lists.createdAt);

    const taskWhereParts: any[] = [eq(tasks.workspaceId, actor.workspaceId)];
    if (!q.include_deleted) taskWhereParts.push(isNull(tasks.deletedAt));
    if (!q.include_drafts) taskWhereParts.push(ne(tasks.status, 'draft'));

    const taskRows = await app.db
      .select()
      .from(tasks)
      .where(and(...taskWhereParts))
      .orderBy(desc(tasks.updatedAt));

    const instanceOverrideRows = await app.db
      .select()
      .from(taskInstanceOverrides)
      .where(eq(taskInstanceOverrides.workspaceId, actor.workspaceId))
      .orderBy(desc(taskInstanceOverrides.updatedAt));

    const linkRows = await app.db
      .select()
      .from(taskLinks)
      .where(eq(taskLinks.workspaceId, actor.workspaceId))
      .orderBy(desc(taskLinks.createdAt));

    const attachmentRows = await app.db
      .select()
      .from(taskAttachments)
      .where(eq(taskAttachments.workspaceId, actor.workspaceId))
      .orderBy(desc(taskAttachments.createdAt));

    const timeBlockRows = q.include_time_blocks
      ? await app.db
          .select()
          .from(timeBlocks)
          .where(eq(timeBlocks.workspaceId, actor.workspaceId))
          .orderBy(desc(timeBlocks.updatedAt))
      : [];

    const reminderRows = q.include_reminders
      ? await app.db
          .select()
          .from(reminders)
          .where(eq(reminders.workspaceId, actor.workspaceId))
          .orderBy(desc(reminders.updatedAt))
      : [];

    const notificationRows = q.include_notifications
      ? await app.db
          .select()
          .from(notifications)
          .where(eq(notifications.workspaceId, actor.workspaceId))
          .orderBy(desc(notifications.createdAt))
      : [];

    const settingsRows = await app.db
      .select()
      .from(workspaceNotificationSettings)
      .where(eq(workspaceNotificationSettings.workspaceId, actor.workspaceId))
      .limit(1);

    const changesetRows = q.include_changesets
      ? await app.db
          .select()
          .from(changesets)
          .where(eq(changesets.workspaceId, actor.workspaceId))
          .orderBy(desc(changesets.createdAt))
      : [];

    const approvalRows = q.include_approvals
      ? await app.db
          .select()
          .from(approvals)
          .where(eq(approvals.workspaceId, actor.workspaceId))
          .orderBy(desc(approvals.createdAt))
      : [];

    const agentRunRows = q.include_agent_runs
      ? await app.db
          .select()
          .from(agentRuns)
          .where(eq(agentRuns.workspaceId, actor.workspaceId))
          .orderBy(desc(agentRuns.startedAt))
      : [];

    const auditRows = q.include_audit
      ? await app.db
          .select()
          .from(auditEvents)
          .where(eq(auditEvents.workspaceId, actor.workspaceId))
          .orderBy(desc(auditEvents.createdAt))
      : [];

    const outboxRows = q.include_outbox
      ? await app.db
          .select()
          .from(outboxEvents)
          .where(eq(outboxEvents.workspaceId, actor.workspaceId))
          .orderBy(desc(outboxEvents.id))
      : [];

    reply.header('content-disposition', `attachment; filename="taskos-export-${actor.workspaceId}.json"`);
    return {
      schema_version: 'taskos.export.v1',
      exported_at: new Date().toISOString(),
      workspace_id: actor.workspaceId,
      lists: listRows,
      tasks: taskRows,
      task_instance_overrides: instanceOverrideRows,
      task_links: linkRows,
      task_attachments: attachmentRows,
      time_blocks: timeBlockRows,
      reminders: reminderRows,
      notifications: notificationRows,
      notification_settings: settingsRows[0] ?? null,
      changesets: changesetRows,
      approvals: approvalRows,
      agent_runs: agentRunRows,
      audit_events: auditRows,
      outbox_events: outboxRows
    };
  });

  app.post('/import/ics:propose', async (req, reply) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const body = z
      .object({
        idempotency_key: z.string().min(1),
        dry_run: z.boolean().optional().default(false),
        list_id: z.string().uuid().nullable().optional(),
        force_list_id: z.boolean().optional().default(false),
        ics: z.string().min(1)
      })
      .parse(req.body);

    req.log.info(
      {
        actor_type: actor.actorType,
        actor_id: actor.actorId,
        workspace_id: actor.workspaceId,
        idempotency_key: body.idempotency_key,
        dry_run: body.dry_run
      },
      'import.ics.propose'
    );

    // idempotency: return existing changeset if already proposed.
    const existing = await app.db
      .select()
      .from(changesets)
      .where(
        and(
          eq(changesets.workspaceId, actor.workspaceId),
          eq(changesets.actorType, actor.actorType),
          eq(changesets.actorId, actor.actorId),
          eq(changesets.idempotencyKey, body.idempotency_key)
        )
      )
      .limit(1);

    if (existing[0]) {
      return { changeset: existing[0] };
    }

    const parsed = parseVtodosFromIcs(body.ics);
    if (parsed.length === 0) {
      throw new ApiError({
        code: 'VALIDATION_ERROR',
        statusCode: 400,
        message: 'No VTODO entries found in ICS payload'
      });
    }

    const vtodos = parsed
      .map((t) => {
        const uid = String(t.uid ?? '').trim();
        if (!uid) return null;

        const title = String(t.summary ?? '').trim() || '(untitled)';
        const description = typeof t.description === 'string' ? t.description : undefined;

        const statusRaw = String(t.status ?? '').toUpperCase().trim();
        let status: 'todo' | 'doing' | 'done' | 'canceled' | undefined;
        if (statusRaw === 'COMPLETED') status = 'done';
        else if (statusRaw === 'IN-PROCESS') status = 'doing';
        else if (statusRaw === 'CANCELLED' || statusRaw === 'CANCELED') status = 'canceled';
        else if (statusRaw === 'NEEDS-ACTION') status = 'todo';

        const startAt = t.dtstart ? parseIcsDateToIsoUtc(t.dtstart) : null;
        const dueAt = t.due ? parseIcsDateToIsoUtc(t.due) : null;

        const tags = Array.isArray(t.categories)
          ? Array.from(new Set(t.categories.map((x) => String(x).trim()).filter(Boolean))).sort()
          : [];

        const p = Number(t.priority ?? 0);
        const priority = Number.isFinite(p) ? Math.max(0, Math.min(9, p)) : 0;

        const rrule = t.rrule ? String(t.rrule).trim() : null;
        const rruleTzid = t.rruleTzid ? String(t.rruleTzid).trim() : null;

        return {
          uid,
          title,
          description,
          status,
          startAt,
          dueAt,
          tags,
          priority,
          rrule,
          rruleTzid
        };
      })
      .filter(Boolean) as Array<{
      uid: string;
      title: string;
      description?: string;
      status?: 'todo' | 'doing' | 'done' | 'canceled';
      startAt: string | null;
      dueAt: string | null;
      tags: string[];
      priority: number;
      rrule: string | null;
      rruleTzid: string | null;
    }>;

    if (vtodos.length === 0) {
      throw new ApiError({
        code: 'VALIDATION_ERROR',
        statusCode: 400,
        message: 'No valid VTODO entries (missing UID/SUMMARY)'
      });
    }

    const uids = vtodos.map((t) => t.uid);
    const existingTasks = await app.db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.workspaceId, actor.workspaceId),
          eq(tasks.sourceType, 'integration'),
          inArray(tasks.sourceRef, uids)
        )
      );

    const byUid = new Map<string, any>();
    for (const r of existingTasks as any[]) {
      if (r.sourceRef) byUid.set(String(r.sourceRef), r);
    }

    const operations: Operation[] = [];
    for (const t of vtodos) {
      const existingTask = byUid.get(t.uid);
      const listId = body.list_id ?? null;

      if (!existingTask) {
        operations.push({
          type: 'task.create',
          task: {
            listId,
            title: t.title,
            description: t.description,
            status: t.status ?? 'todo',
            priority: t.priority,
            tags: t.tags,
            sourceType: 'integration',
            sourceRef: t.uid,
            startAt: t.startAt,
            dueAt: t.dueAt,
            rrule: t.rrule,
            rruleTzid: t.rruleTzid
          }
        });
        continue;
      }

      // If the existing task is soft-deleted, restore it first.
      if (existingTask.deletedAt) {
        operations.push({
          type: 'task.restore',
          taskId: existingTask.id,
          expectedVersion: existingTask.version ?? undefined
        });
      }

      const patch: any = {};
      if (existingTask.title !== t.title) patch.title = t.title;
      if (typeof t.description === 'string' && existingTask.description !== t.description) patch.description = t.description;
      if (t.status && existingTask.status !== t.status) patch.status = t.status;
      if (Number(existingTask.priority ?? 0) !== t.priority) patch.priority = t.priority;

      const existingTags = Array.isArray(existingTask.tags) ? existingTask.tags : [];
      if (JSON.stringify(existingTags) !== JSON.stringify(t.tags)) patch.tags = t.tags;

      const existingStartIso = existingTask.startAt ? new Date(existingTask.startAt).toISOString() : null;
      const existingDueIso = existingTask.dueAt ? new Date(existingTask.dueAt).toISOString() : null;
      if (t.startAt && existingStartIso !== t.startAt) patch.startAt = t.startAt;
      if (t.dueAt && existingDueIso !== t.dueAt) patch.dueAt = t.dueAt;
      if (t.rrule !== null && String(existingTask.rrule ?? null) !== t.rrule) patch.rrule = t.rrule;
      if (t.rruleTzid !== null && String(existingTask.rruleTzid ?? null) !== t.rruleTzid) patch.rruleTzid = t.rruleTzid;

      if (body.force_list_id && listId !== null && existingTask.listId !== listId) patch.listId = listId;

      if (Object.keys(patch).length > 0) {
        operations.push({
          type: 'task.update',
          taskId: existingTask.id,
          patch,
          expectedVersion: existingTask.version ?? undefined
        } as any);
      }
    }

    if (operations.length === 0) {
      throw new ApiError({
        code: 'VALIDATION_ERROR',
        statusCode: 400,
        message: 'ICS import produced no changes'
      });
    }

    await authorizeOperationsForActor(app.db, actor, operations);

    const computedDiff = await computeDiff({
      db: app.db,
      workspaceId: actor.workspaceId,
      operations
    });

    const policy = decidePolicy({ actorType: actor.actorType, actorId: actor.actorId, actorScopes: actor.scopes, actorRole: (actor as any).role ?? null, operations });
    if (policy.decision === 'DENY') {
      throw new ApiError({
        code: 'POLICY_DENIED',
        statusCode: 403,
        message: policy.reason,
        details: { policy }
      });
    }

    if (body.dry_run) {
      return {
        changeset: {
          id: 'dry_run',
          workspaceId: actor.workspaceId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentRunId: null,
          idempotencyKey: body.idempotency_key,
          operations,
          computedDiff,
          riskScore: policy.riskScore,
          policyDecision: policy.decision,
          policyReason: policy.reason,
          status: policy.decision === 'REQUIRE_APPROVAL' ? 'requires_approval' : 'proposed',
          appliedAt: null,
          createdAt: nowIso(),
          updatedAt: nowIso()
        }
      };
    }

    const created = await app.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(changesets)
        .values({
          workspaceId: actor.workspaceId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentRunId: null,
          idempotencyKey: body.idempotency_key,
          operations,
          computedDiff,
          riskScore: policy.riskScore,
          policyDecision: policy.decision,
          policyReason: policy.reason,
          status: policy.decision === 'REQUIRE_APPROVAL' ? 'requires_approval' : 'proposed'
        })
        .returning();

      if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create changeset' });

      if (policy.decision === 'REQUIRE_APPROVAL') {
        const appr = await createApprovalRowForChangeset({ tx, workspaceId: actor.workspaceId, changesetId: row.id, actor });

        await tx.insert(outboxEvents).values({
          workspaceId: actor.workspaceId,
          eventType: 'approval.created',
          aggregateType: 'approval',
          aggregateId: appr.id,
          payload: {
            approval_id: appr.id,
            changeset_id: row.id,
            actor
          }
        });

        const settings = await loadWorkspaceNotificationSettingsRow(tx, actor.workspaceId);
        if ((settings as any).approvalsEnabled) {
          const notif = await upsertNotificationByDedupeKey({
            tx,
            workspaceId: actor.workspaceId,
            type: 'approval',
            resourceType: 'approval',
            resourceId: appr.id,
            dedupeKey: `approval.created:${appr.id}`,
            payload: { approval_id: appr.id, changeset_id: row.id }
          });
          if (notif) await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
        }
      }

      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: 'changeset.proposed',
        aggregateType: 'changeset',
        aggregateId: row.id,
        payload: {
          changeset: row,
          actor
        }
      });

      return row;
    });

    req.log.info(
      {
        changeset_id: created.id,
        policy_decision: created.policyDecision,
        status: created.status,
        risk_score: created.riskScore,
        vtodos: vtodos.length,
        operations: operations.length
      },
      'import.ics.proposed'
    );

    reply.status(201);
    return { changeset: created };
  });

  app.post('/import/json:propose', async (req, reply) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');
    await requireWorkspaceOwner(app.db, actor);

    const body = z
      .object({
        idempotency_key: z.string().min(1),
        dry_run: z.boolean().optional().default(false),
        include_deleted: z.coerce.boolean().optional().default(true),
        include_drafts: z.coerce.boolean().optional().default(true),
        include_links: z.coerce.boolean().optional().default(true),
        include_attachments: z.coerce.boolean().optional().default(true),
        include_instance_overrides: z.coerce.boolean().optional().default(true),
        include_reminders: z.coerce.boolean().optional().default(true),
        include_notification_settings: z.coerce.boolean().optional().default(true),
        include_time_blocks: z.coerce.boolean().optional().default(true),
        export: z.any()
      })
      .parse(req.body);

    req.log.info(
      {
        actor_type: actor.actorType,
        actor_id: actor.actorId,
        workspace_id: actor.workspaceId,
        idempotency_key: body.idempotency_key,
        dry_run: body.dry_run
      },
      'import.json.propose'
    );

    // idempotency: return existing changeset if already proposed.
    const existing = await app.db
      .select()
      .from(changesets)
      .where(
        and(
          eq(changesets.workspaceId, actor.workspaceId),
          eq(changesets.actorType, actor.actorType),
          eq(changesets.actorId, actor.actorId),
          eq(changesets.idempotencyKey, body.idempotency_key)
        )
      )
      .limit(1);

    if (existing[0]) {
      return { changeset: existing[0] };
    }

    const exp = body.export as any;
    if (!exp || exp.schema_version !== 'taskos.export.v1') {
      throw new ApiError({
        code: 'VALIDATION_ERROR',
        statusCode: 400,
        message: 'Invalid export payload (expected schema_version=taskos.export.v1)'
      });
    }

    const exportLists: any[] = Array.isArray(exp.lists) ? exp.lists : [];
    const exportTasks: any[] = Array.isArray(exp.tasks) ? exp.tasks : [];
    const exportLinks: any[] = Array.isArray(exp.task_links) ? exp.task_links : [];
    const exportAttachments: any[] = Array.isArray(exp.task_attachments) ? exp.task_attachments : [];
    const exportOverrides: any[] = Array.isArray(exp.task_instance_overrides) ? exp.task_instance_overrides : [];
    const exportReminders: any[] = Array.isArray(exp.reminders) ? exp.reminders : [];
    const exportTimeBlocks: any[] = Array.isArray(exp.time_blocks) ? exp.time_blocks : [];
    const exportSettings: any = exp.notification_settings ?? null;

    const operations: Operation[] = [];
    const listIdMap = new Map<string, string>(); // old -> new/existing
    const taskIdMap = new Map<string, string>(); // old -> new

    const deletedNewTaskIds: string[] = [];
    const parentUpdates: Array<{ childOldId: string; parentOldId: string }> = [];

    // Lists: by default, map by name to avoid duplicates; otherwise create a new list with a fresh id.
    const exportListNames = Array.from(
      new Set(exportLists.map((l) => asStringOrNull(l?.name)).filter(Boolean) as string[])
    );
    const existingListsByName = exportListNames.length
      ? await app.db
          .select()
          .from(lists)
          .where(and(eq(lists.workspaceId, actor.workspaceId), inArray(lists.name, exportListNames)))
      : [];
    const existingListByName = new Map(existingListsByName.map((l: any) => [l.name, l]));

    for (const l of exportLists) {
      const oldId = asStringOrNull(l?.id);
      const name = asStringOrNull(l?.name);
      if (!oldId || !z.string().uuid().safeParse(oldId).success) continue;
      if (!name) continue;

      const hit = existingListByName.get(name);
      if (hit) {
        listIdMap.set(oldId, hit.id);
        continue;
      }

      const newId = randomUUID();
      listIdMap.set(oldId, newId);
      operations.push({
        type: 'list.create',
        list: { id: newId, name, sortOrder: Number.isFinite(Number(l.sortOrder)) ? Number(l.sortOrder) : 0 }
      });
    }

    // Tasks: always create new tasks with fresh ids (so imports can target a different workspace safely).
    for (const t of exportTasks) {
      const oldId = asStringOrNull(t?.id);
      if (!oldId || !z.string().uuid().safeParse(oldId).success) continue;

      const deletedAt = asIsoOrNull(t?.deletedAt);
      if (deletedAt && !body.include_deleted) continue;

      const statusRaw = asStringOrNull(t?.status) ?? 'todo';
      if (statusRaw === 'draft' && !body.include_drafts) continue;

      const newId = randomUUID();
      taskIdMap.set(oldId, newId);
      if (deletedAt && body.include_deleted) deletedNewTaskIds.push(newId);

      const oldListId = asStringOrNull(t?.listId);
      const mappedListId = oldListId ? listIdMap.get(oldListId) ?? null : null;

      const title = asStringOrNull(t?.title) ?? '(untitled)';
      const description = typeof t?.description === 'string' ? t.description : '';
      const priority = Number.isFinite(Number(t?.priority)) ? Number(t.priority) : 0;
      const tags = Array.isArray(t?.tags) ? t.tags.map((x: any) => String(x)).filter(Boolean) : [];
      const sourceType = asStringOrNull(t?.sourceType) ?? undefined;
      const sourceRef = asStringOrNull(t?.sourceRef) ?? undefined;
      const rrule = typeof t?.rrule === 'string' ? t.rrule : null;
      const rruleTzid = typeof t?.rruleTzid === 'string' ? t.rruleTzid : null;
      const startAt = asIsoOrNull(t?.startAt);
      const dueAt = asIsoOrNull(t?.dueAt);
      const estimatedMinutes = t?.estimatedMinutes == null ? null : Number(t.estimatedMinutes);
      const parentOldId = asStringOrNull(t?.parentTaskId);

      operations.push({
        type: 'task.create',
        task: {
          id: newId,
          listId: mappedListId,
          title,
          description,
          status: statusRaw as any,
          priority,
          tags,
          sourceType: sourceType as any,
          sourceRef: sourceRef ?? undefined,
          rrule,
          rruleTzid,
          startAt,
          dueAt,
          estimatedMinutes: Number.isFinite(estimatedMinutes as any) ? (estimatedMinutes as any) : null,
          parentTaskId: null
        }
      });

      if (parentOldId && z.string().uuid().safeParse(parentOldId).success) {
        parentUpdates.push({ childOldId: oldId, parentOldId });
      }
    }

    // Parent links: do after creates so FK is satisfied.
    for (const u of parentUpdates) {
      const childNew = taskIdMap.get(u.childOldId);
      const parentNew = taskIdMap.get(u.parentOldId);
      if (!childNew || !parentNew) continue;
      operations.push({
        type: 'task.update',
        taskId: childNew,
        patch: { parentTaskId: parentNew }
      } as any);
    }

    // TimeBlocks.
    if (body.include_time_blocks) {
      for (const b of exportTimeBlocks) {
        const startAt = asIsoOrNull(b?.startAt);
        const endAt = asIsoOrNull(b?.endAt);
        if (!startAt || !endAt) continue;

        const oldTaskId = asStringOrNull(b?.taskId);
        let mappedTaskId: string | null = null;
        if (oldTaskId && z.string().uuid().safeParse(oldTaskId).success) {
          mappedTaskId = taskIdMap.get(oldTaskId) ?? null;
        }

        const title = typeof b?.title === 'string' ? b.title : '';

        operations.push({
          type: 'timeblock.create',
          timeblock: {
            id: randomUUID(),
            taskId: mappedTaskId,
            title,
            startAt,
            endAt
          }
        });
      }
    }

    // Instance overrides.
    if (body.include_instance_overrides) {
      for (const o of exportOverrides) {
        const oldTaskId = asStringOrNull(o?.taskId);
        const occ = asIsoOrNull(o?.occurrenceAt);
        if (!oldTaskId || !occ) continue;
        if (!z.string().uuid().safeParse(oldTaskId).success) continue;
        const taskId = taskIdMap.get(oldTaskId);
        if (!taskId) continue;

        const status = asStringOrNull(o?.status);
        if (status && status !== 'todo') {
          if (status === 'done' || status === 'skipped') {
            operations.push({
              type: 'task.instance.set_status',
              taskId,
              occurrenceAt: occ,
              status: status as any
            });
          }
        }

        const patch: any = {};
        if (typeof o?.titleOverride === 'string' && o.titleOverride.trim()) patch.title = o.titleOverride;
        if (typeof o?.descriptionOverride === 'string' && o.descriptionOverride.trim()) patch.description = o.descriptionOverride;
        if (Object.keys(patch).length > 0) {
          operations.push({
            type: 'task.instance.override',
            taskId,
            occurrenceAt: occ,
            patch
          });
        }
      }
    }

    // Links.
    if (body.include_links) {
      for (const l of exportLinks) {
        const oldTaskId = asStringOrNull(l?.taskId);
        const url = asStringOrNull(l?.url);
        if (!oldTaskId || !url) continue;
        if (!z.string().uuid().safeParse(oldTaskId).success) continue;
        const taskId = taskIdMap.get(oldTaskId);
        if (!taskId) continue;
        const title = typeof l?.title === 'string' ? l.title : undefined;
        operations.push({ type: 'task.link.add', taskId, link: { url, title } });
      }
    }

    // Attachments (metadata only; URLs are assumed to be externally accessible).
    if (body.include_attachments) {
      for (const a of exportAttachments) {
        const oldTaskId = asStringOrNull(a?.taskId);
        const url = asStringOrNull(a?.url);
        if (!oldTaskId || !url) continue;
        if (!z.string().uuid().safeParse(oldTaskId).success) continue;
        const taskId = taskIdMap.get(oldTaskId);
        if (!taskId) continue;

        const title = typeof a?.title === 'string' ? a.title : undefined;
        const contentType = typeof a?.contentType === 'string' ? a.contentType : undefined;
        const bytes = Number.isFinite(Number(a?.bytes)) ? Number(a.bytes) : undefined;

        operations.push({
          type: 'task.attachment.add',
          taskId,
          attachment: { url, title, contentType, bytes }
        });
      }
    }

    // Reminders (scheduled only).
    if (body.include_reminders) {
      for (const r of exportReminders) {
        const oldTaskId = asStringOrNull(r?.taskId);
        if (!oldTaskId || !z.string().uuid().safeParse(oldTaskId).success) continue;
        const taskId = taskIdMap.get(oldTaskId);
        if (!taskId) continue;
        const status = asStringOrNull(r?.status) ?? 'scheduled';
        if (status !== 'scheduled') continue;

        const kind = asStringOrNull(r?.kind);
        if (kind !== 'absolute' && kind !== 'relative_due') continue;
        const tzid = asStringOrNull(r?.tzid) ?? undefined;

        if (kind === 'absolute') {
          const remindAt = asIsoOrNull(r?.remindAt);
          if (!remindAt) continue;
          operations.push({ type: 'reminder.create', taskId, kind: 'absolute', remindAt, tzid });
        } else {
          const offsetMinutes = Number.isFinite(Number(r?.offsetMinutes)) ? Number(r.offsetMinutes) : 0;
          operations.push({ type: 'reminder.create', taskId, kind: 'relative_due', offsetMinutes, tzid });
        }
      }
    }

    // Notification settings.
    if (body.include_notification_settings && exportSettings) {
      const patch: any = {};
      if (typeof exportSettings.remindersEnabled === 'boolean') patch.remindersEnabled = exportSettings.remindersEnabled;
      if (typeof exportSettings.approvalsEnabled === 'boolean') patch.approvalsEnabled = exportSettings.approvalsEnabled;
      if (typeof exportSettings.agentFailuresEnabled === 'boolean') patch.agentFailuresEnabled = exportSettings.agentFailuresEnabled;
      if (typeof exportSettings.syncFailuresEnabled === 'boolean') patch.syncFailuresEnabled = exportSettings.syncFailuresEnabled;
      if (typeof exportSettings.dndEnabled === 'boolean') patch.dndEnabled = exportSettings.dndEnabled;
      if ('dndStartMin' in exportSettings) patch.dndStartMin = exportSettings.dndStartMin ?? null;
      if ('dndEndMin' in exportSettings) patch.dndEndMin = exportSettings.dndEndMin ?? null;
      if ('tzid' in exportSettings) patch.tzid = exportSettings.tzid ?? null;

      if (Object.keys(patch).length > 0) {
        operations.push({ type: 'notification_settings.update', patch });
      }
    }

    // Deleted tasks: soft-delete at the end so we can attach links/reminders first.
    for (const id of deletedNewTaskIds) {
      operations.push({ type: 'task.soft_delete', taskId: id } as any);
    }

    if (operations.length === 0) {
      throw new ApiError({
        code: 'VALIDATION_ERROR',
        statusCode: 400,
        message: 'JSON import produced no changes'
      });
    }

    await authorizeOperationsForActor(app.db, actor, operations);

    const computedDiff = await computeDiff({
      db: app.db,
      workspaceId: actor.workspaceId,
      operations
    });

    const policy = decidePolicy({ actorType: actor.actorType, actorId: actor.actorId, actorScopes: actor.scopes, actorRole: (actor as any).role ?? null, operations });
    if (policy.decision === 'DENY') {
      throw new ApiError({
        code: 'POLICY_DENIED',
        statusCode: 403,
        message: policy.reason,
        details: { policy }
      });
    }

    if (body.dry_run) {
      return {
        changeset: {
          id: 'dry_run',
          workspaceId: actor.workspaceId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentRunId: null,
          idempotencyKey: body.idempotency_key,
          operations,
          computedDiff,
          riskScore: policy.riskScore,
          policyDecision: policy.decision,
          policyReason: policy.reason,
          status: policy.decision === 'REQUIRE_APPROVAL' ? 'requires_approval' : 'proposed',
          appliedAt: null,
          createdAt: nowIso(),
          updatedAt: nowIso()
        }
      };
    }

    const created = await app.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(changesets)
        .values({
          workspaceId: actor.workspaceId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentRunId: null,
          idempotencyKey: body.idempotency_key,
          operations,
          computedDiff,
          riskScore: policy.riskScore,
          policyDecision: policy.decision,
          policyReason: policy.reason,
          status: policy.decision === 'REQUIRE_APPROVAL' ? 'requires_approval' : 'proposed'
        })
        .returning();

      if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create changeset' });

      if (policy.decision === 'REQUIRE_APPROVAL') {
        const appr = await createApprovalRowForChangeset({ tx, workspaceId: actor.workspaceId, changesetId: row.id, actor });

        await tx.insert(outboxEvents).values({
          workspaceId: actor.workspaceId,
          eventType: 'approval.created',
          aggregateType: 'approval',
          aggregateId: appr.id,
          payload: {
            approval_id: appr.id,
            changeset_id: row.id,
            actor
          }
        });

        const settings = await loadWorkspaceNotificationSettingsRow(tx, actor.workspaceId);
        if ((settings as any).approvalsEnabled) {
          const notif = await upsertNotificationByDedupeKey({
            tx,
            workspaceId: actor.workspaceId,
            type: 'approval',
            resourceType: 'approval',
            resourceId: appr.id,
            dedupeKey: `approval.created:${appr.id}`,
            payload: { approval_id: appr.id, changeset_id: row.id }
          });
          if (notif) await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
        }
      }

      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: 'changeset.proposed',
        aggregateType: 'changeset',
        aggregateId: row.id,
        payload: {
          changeset: row,
          actor
        }
      });

      return row;
    });

    reply.status(201);
    return { changeset: created };
  });

  app.post('/me/tokens', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const body = z
      .object({
        scopes: z.array(z.string().min(1)).optional().default(actor.scopes)
      })
      .parse(req.body ?? {});

    // Only allow minting a token for self (MVP).
    const secret = `${actor.actorType}_${randomUUID().replaceAll('-', '')}`;
    const hash = sha256Hex(secret);

    const [row] = await app.db
      .insert(authTokens)
      .values({
        workspaceId: actor.workspaceId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        tokenHash: hash,
        scopes: body.scopes
      })
      .returning();

    if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create token' });
    return { token: secret, token_id: row.id, scopes: row.scopes };
  });

  // Mint an app-specific token for CalDAV clients.
  // The token is stored as actorType=integration so all CalDAV writes are attributed as integrations,
  // while still linking actorId to the user for auditability.
  app.post('/me/caldav-tokens', async (req, reply) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can mint CalDAV token' });
    }

    const body = z
      .object({
        scopes: z.array(z.string().min(1)).optional().default(['read', 'write'])
      })
      .parse(req.body ?? {});

    const secret = `caldav_${randomUUID().replaceAll('-', '')}`;
    const hash = sha256Hex(secret);

    const [row] = await app.db
      .insert(authTokens)
      .values({
        workspaceId: actor.workspaceId,
        actorType: 'integration',
        actorId: actor.actorId,
        tokenHash: hash,
        scopes: body.scopes
      })
      .returning();

    if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create token' });
    reply.status(201);
    return { token: secret, token_id: row.id, scopes: row.scopes };
  });

  app.post('/tokens/:id/revoke', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);

    // MVP: allow revoking only own tokens.
    const [row] = await app.db
      .update(authTokens)
      .set({ isRevoked: true, revokedAt: new Date() })
      .where(
        and(
          eq(authTokens.workspaceId, actor.workspaceId),
          eq(authTokens.id, p.id),
          eq(authTokens.actorType, actor.actorType),
          eq(authTokens.actorId, actor.actorId)
        )
      )
      .returning();

    if (!row) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Token not found' });
    return { revoked: true };
  });

  app.get('/agent-principals', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const rows = await app.db
      .select()
      .from(agentPrincipals)
      .where(eq(agentPrincipals.workspaceId, actor.workspaceId))
      .orderBy(desc(agentPrincipals.createdAt))
      .limit(200);

    return { agent_principals: rows };
  });

  app.post('/agent-principals', async (req, reply) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can create agent principal' });
    }

    const body = z.object({ name: z.string().min(1) }).parse(req.body ?? {});
    const [row] = await app.db
      .insert(agentPrincipals)
      .values({ workspaceId: actor.workspaceId, name: body.name, createdAt: new Date() })
      .returning();

    if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create agent principal' });
    reply.status(201);
    return { agent_principal: row };
  });

  app.post('/agent-principals/:id/tokens', async (req, reply) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can mint agent token' });
    }

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z.object({ scopes: z.array(z.string().min(1)).optional().default(['read', 'write']) }).parse(req.body ?? {});

    const [agent] = await app.db
      .select()
      .from(agentPrincipals)
      .where(and(eq(agentPrincipals.workspaceId, actor.workspaceId), eq(agentPrincipals.id, p.id)))
      .limit(1);

    if (!agent) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Agent principal not found' });

    const secret = `agent_${randomUUID().replaceAll('-', '')}`;
    const hash = sha256Hex(secret);

    const [row] = await app.db
      .insert(authTokens)
      .values({
        workspaceId: actor.workspaceId,
        actorType: 'agent',
        actorId: agent.id,
        tokenHash: hash,
        scopes: body.scopes
      })
      .returning();

    if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create token' });
    reply.status(201);
    return { token: secret, token_id: row.id, scopes: row.scopes, agent_principal_id: agent.id };
  });

  app.get('/changesets', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        status: z
          .enum(['proposed', 'requires_approval', 'approved', 'rejected', 'applied', 'expired'])
          .optional(),
        limit: z.coerce.number().int().min(1).max(200).optional().default(50)
      })
      .parse(req.query);

    const whereParts: any[] = [eq(changesets.workspaceId, actor.workspaceId)];
    if (q.status) whereParts.push(eq(changesets.status, q.status));
    if ((actor.actorType === 'human' || actor.actorType === 'integration') && !actorIsAdminOrOwner(actor)) {
      whereParts.push(eq(changesets.actorType, actor.actorType));
      whereParts.push(eq(changesets.actorId, actor.actorId));
    }

    const rows = await app.db
      .select()
      .from(changesets)
      .where(and(...whereParts))
      .orderBy(desc(changesets.createdAt))
      .limit(q.limit);

    return { changesets: rows };
  });

  app.get('/changesets/:id', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    const [row] = await app.db
      .select()
      .from(changesets)
      .where(
        and(
          eq(changesets.workspaceId, actor.workspaceId),
          eq(changesets.id, p.id),
          (actor.actorType === 'human' || actor.actorType === 'integration') && !actorIsAdminOrOwner(actor)
            ? and(eq(changesets.actorType, actor.actorType), eq(changesets.actorId, actor.actorId))
            : sql`true`
        )
      )
      .limit(1);

    if (!row) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'ChangeSet not found' });
    return { changeset: row };
  });

  app.get('/lists', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const whereParts: any[] = [eq(lists.workspaceId, actor.workspaceId)];
    if (actor.actorType === 'human' || actor.actorType === 'integration') {
      if (!actorIsAdminOrOwner(actor)) {
        whereParts.push(
          or(
            eq(lists.access, 'workspace'),
            sql`exists (
              select 1 from list_members lm
              where lm.workspace_id = ${actor.workspaceId}
                and lm.list_id = ${lists.id}
                and lm.user_id = ${actor.actorId}
            )`
          )
        );
      }
    }

    const rows = await app.db
      .select()
      .from(lists)
      .where(and(...whereParts))
      .orderBy(lists.sortOrder, lists.createdAt);
    return { lists: rows };
  });

  app.get('/lists/create-options', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const rows = await app.db
      .select()
      .from(lists)
      .where(eq(lists.workspaceId, actor.workspaceId))
      .orderBy(lists.sortOrder, lists.createdAt);

    return { lists: rows };
  });

  // Alias for clients that model "projects" at the same level as lists.
  // MVP: projects == lists (no separate projects table yet).
  app.get('/projects', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const whereParts: any[] = [eq(lists.workspaceId, actor.workspaceId)];
    if (actor.actorType === 'human' || actor.actorType === 'integration') {
      if (!actorIsAdminOrOwner(actor)) {
        whereParts.push(
          or(
            eq(lists.access, 'workspace'),
            sql`exists (
              select 1 from list_members lm
              where lm.workspace_id = ${actor.workspaceId}
                and lm.list_id = ${lists.id}
                and lm.user_id = ${actor.actorId}
            )`
          )
        );
      }
    }

    const rows = await app.db
      .select()
      .from(lists)
      .where(and(...whereParts))
      .orderBy(lists.sortOrder, lists.createdAt);
    return { projects: rows };
  });

  app.get('/lists/:id/members', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    await requireListAccess(app.db, actor, p.id, 'read');

    const rows = await app.db
      .select({ user: users, role: listMembers.role, createdAt: listMembers.createdAt })
      .from(listMembers)
      .innerJoin(users, eq(users.id, listMembers.userId))
      .where(and(eq(listMembers.workspaceId, actor.workspaceId), eq(listMembers.listId, p.id)))
      .orderBy(users.email)
      .limit(500);

    return {
      members: rows.map((r: any) => ({
        user: r.user,
        role: r.role,
        createdAt: r.createdAt
      }))
    };
  });

  // Update list access mode - BOSS or current list admin can do this
  app.put('/lists/:id/access', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z.object({
      access: z.enum(['workspace', 'restricted'])
    }).parse(req.body);

    // Verify list exists in workspace
    const [list] = await app.db
      .select()
      .from(lists)
      .where(and(eq(lists.workspaceId, actor.workspaceId), eq(lists.id, p.id)))
      .limit(1);

    if (!list) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'List not found' });
    }

    await requireListAdmin(app.db, actor, p.id);

    const [updated] = await app.db
      .update(lists)
      .set({ access: body.access, updatedAt: new Date() })
      .where(eq(lists.id, p.id))
      .returning();

    return { list: updated };
  });

  // Add or update list member permission - BOSS or current list admin can do this
  app.put('/lists/:id/members/:userId', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const p = z.object({
      id: z.string().uuid(),
      userId: z.string().uuid()
    }).parse(req.params);

    const body = z.object({
      role: z.enum(['viewer', 'editor'])
    }).parse(req.body);

    // Verify list exists in workspace
    const [list] = await app.db
      .select()
      .from(lists)
      .where(and(eq(lists.workspaceId, actor.workspaceId), eq(lists.id, p.id)))
      .limit(1);

    if (!list) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'List not found' });
    }

    await requireListAdmin(app.db, actor, p.id);

    // Verify user is a workspace member
    const [wsMember] = await app.db
      .select()
      .from(workspaceMembers)
      .where(and(
        eq(workspaceMembers.workspaceId, actor.workspaceId),
        eq(workspaceMembers.userId, p.userId)
      ))
      .limit(1);

    if (!wsMember) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'User is not a workspace member' });
    }

    // Upsert list member
    const now = new Date();
    const [existing] = await app.db
      .select()
      .from(listMembers)
      .where(and(
        eq(listMembers.workspaceId, actor.workspaceId),
        eq(listMembers.listId, p.id),
        eq(listMembers.userId, p.userId)
      ))
      .limit(1);

    let result;
    if (existing) {
      const [updated] = await app.db
        .update(listMembers)
        .set({ role: body.role })
        .where(and(
          eq(listMembers.workspaceId, actor.workspaceId),
          eq(listMembers.listId, p.id),
          eq(listMembers.userId, p.userId)
        ))
        .returning();
      result = updated;
    } else {
      const [created] = await app.db
        .insert(listMembers)
        .values({
          workspaceId: actor.workspaceId,
          listId: p.id,
          userId: p.userId,
          role: body.role,
          createdAt: now
        })
        .returning();
      result = created;
    }

    return { member: result };
  });

  // Remove list member permission - BOSS or current list admin can do this
  app.delete('/lists/:id/members/:userId', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const p = z.object({
      id: z.string().uuid(),
      userId: z.string().uuid()
    }).parse(req.params);

    await requireListAdmin(app.db, actor, p.id);

    await app.db
      .delete(listMembers)
      .where(and(
        eq(listMembers.workspaceId, actor.workspaceId),
        eq(listMembers.listId, p.id),
        eq(listMembers.userId, p.userId)
      ));

    return { ok: true };
  });

  app.get('/tasks', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        list_id: z.string().uuid().optional(),
        status: z.enum(['todo', 'doing', 'done', 'canceled', 'draft']).optional(),
        include_deleted: z.coerce.boolean().optional().default(false),
        only_deleted: z.coerce.boolean().optional().default(false),
        due_from: z.string().datetime().optional(),
        due_to: z.string().datetime().optional(),
        q: z.string().min(1).optional(),
        limit: z.coerce.number().int().min(1).max(5000).optional().default(50),
        cursor: z.string().uuid().optional()
      })
      .parse(req.query);

    if (q.list_id) {
      await requireListAccess(app.db, actor, q.list_id, 'read');
    }

    const whereParts = [eq(tasks.workspaceId, actor.workspaceId)];
    if (q.list_id) whereParts.push(eq(tasks.listId, q.list_id));
    if (q.status) whereParts.push(eq(tasks.status, q.status));
    if (q.only_deleted) whereParts.push(isNotNull(tasks.deletedAt));
    else if (!q.include_deleted) whereParts.push(isNull(tasks.deletedAt));
    if (q.due_from) whereParts.push(gte(tasks.dueAt, new Date(q.due_from)));
    if (q.due_to) whereParts.push(lte(tasks.dueAt, new Date(q.due_to)));
    if (q.q) {
      const term = or(ilike(tasks.title, `%${q.q}%`), ilike(tasks.description, `%${q.q}%`));
      if (term) whereParts.push(term);
    }
    if (q.cursor) whereParts.push(gt(tasks.id, q.cursor));

    if (!q.list_id && (actor.actorType === 'human' || actor.actorType === 'integration') && !actorIsAdminOrOwner(actor)) {
      whereParts.push(
        sql`(
          ${tasks.listId} is null
          or exists (
            select 1 from lists l
            where l.workspace_id = ${actor.workspaceId}
              and l.id = ${tasks.listId}
              and l.access = 'workspace'
          )
          or exists (
            select 1 from list_members lm
            where lm.workspace_id = ${actor.workspaceId}
              and lm.list_id = ${tasks.listId}
              and lm.user_id = ${actor.actorId}
          )
        )`
      );
    }

    const rows = await app.db
      .select()
      .from(tasks)
      .where(and(...whereParts))
      .orderBy(tasks.id)
      .limit(q.limit);

    const nextCursor = rows.length === q.limit ? rows[rows.length - 1]?.id : null;
    return { tasks: rows, next_cursor: nextCursor };
  });

  // --- Optional personal modules (Pomodoro / Habits / Anniversaries) ---
  app.get('/focus-sessions', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        status: z.enum(['running', 'finished', 'canceled']).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional().default(50)
      })
      .parse(req.query);

    const whereParts: any[] = [eq(focusSessions.workspaceId, actor.workspaceId)];
    if (q.status) whereParts.push(eq(focusSessions.status, q.status));

    // Focus sessions are personal: default to "only self" for non-admin humans/integrations.
    if ((actor.actorType === 'human' || actor.actorType === 'integration') && !actorIsAdminOrOwner(actor)) {
      whereParts.push(eq(focusSessions.userId, actor.actorId));
    }

    const rows = await app.db
      .select()
      .from(focusSessions)
      .where(and(...whereParts))
      .orderBy(desc(focusSessions.createdAt))
      .limit(q.limit);

    return { focus_sessions: rows };
  });

  app.get('/habits', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        include_archived: z.coerce.boolean().optional().default(false),
        limit: z.coerce.number().int().min(1).max(500).optional().default(200)
      })
      .parse(req.query);

    const whereParts: any[] = [eq(habits.workspaceId, actor.workspaceId)];
    if (!q.include_archived) whereParts.push(isNull(habits.archivedAt));

    const rows = await app.db
      .select()
      .from(habits)
      .where(and(...whereParts))
      .orderBy(desc(habits.createdAt))
      .limit(q.limit);

    return { habits: rows };
  });

  // Convenience: fetch all habit entries for a given day across habits.
  app.get('/habit-entries', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        day: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/)
      })
      .parse(req.query);

    const rows = await app.db
      .select()
      .from(habitEntries)
      .where(and(eq(habitEntries.workspaceId, actor.workspaceId), eq(habitEntries.day, q.day)))
      .orderBy(desc(habitEntries.updatedAt))
      .limit(2000);

    return { entries: rows };
  });

  app.get('/anniversaries', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        include_deleted: z.coerce.boolean().optional().default(false),
        limit: z.coerce.number().int().min(1).max(500).optional().default(200)
      })
      .parse(req.query);

    const whereParts: any[] = [eq(anniversaries.workspaceId, actor.workspaceId)];
    if (!q.include_deleted) whereParts.push(isNull(anniversaries.deletedAt));

    const rows = await app.db
      .select()
      .from(anniversaries)
      .where(and(...whereParts))
      .orderBy(desc(anniversaries.createdAt))
      .limit(q.limit);

    return { anniversaries: rows };
  });

  app.get('/task-instances', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        from: z.string().datetime(),
        to: z.string().datetime(),
        list_id: z.string().uuid().optional(),
        include_skipped: z.coerce.boolean().optional().default(false),
        limit: z.coerce.number().int().min(1).max(5000).optional().default(500)
      })
      .parse(req.query);

    if (q.list_id) {
      await requireListAccess(app.db, actor, q.list_id, 'read');
    }

    const from = new Date(q.from);
    const to = new Date(q.to);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid from/to' });
    }

    const whereParts: any[] = [
      eq(tasks.workspaceId, actor.workspaceId),
      isNull(tasks.deletedAt),
      isNotNull(tasks.rrule),
      isNotNull(tasks.dueAt)
    ];
    if (q.list_id) whereParts.push(eq(tasks.listId, q.list_id));
    if (!q.list_id && (actor.actorType === 'human' || actor.actorType === 'integration') && !actorIsAdminOrOwner(actor)) {
      whereParts.push(
        sql`(
          ${tasks.listId} is null
          or exists (
            select 1 from lists l
            where l.workspace_id = ${actor.workspaceId}
              and l.id = ${tasks.listId}
              and l.access = 'workspace'
          )
          or exists (
            select 1 from list_members lm
            where lm.workspace_id = ${actor.workspaceId}
              and lm.list_id = ${tasks.listId}
              and lm.user_id = ${actor.actorId}
          )
        )`
      );
    }

    const rows = await app.db
      .select()
      .from(tasks)
      .where(and(...whereParts))
      .orderBy(desc(tasks.updatedAt))
      .limit(500);

    const occurrences: Array<{
      id: string;
      taskId: string;
      title: string;
      status: 'todo' | 'done' | 'skipped';
      dueAt: string;
      listId: string | null;
      sourceType: string;
      sourceRef: string | null;
      rrule: string;
      rruleTzid: string | null;
    }> = [];

    for (const t of rows as any[]) {
      if (!t.rrule || !t.dueAt) continue;
      const tzid = t.rruleTzid || 'UTC';
      let expanded: any[] = [];
      try {
        expanded = expandOccurrences({
          rrule: t.rrule,
          tzid,
          anchorDueAtIso: new Date(t.dueAt).toISOString(),
          rangeFromIso: from.toISOString(),
          rangeToIso: to.toISOString(),
          max: Math.min(200, q.limit)
        });
      } catch {
        expanded = [];
      }

      for (const dt of expanded) {
        const dueAt = dt.toUTC().toISO();
        if (!dueAt) continue;
        const id = `${t.id}:${dueAt}`;
        occurrences.push({
          id,
          taskId: t.id,
          title: t.title,
          status: 'todo',
          dueAt,
          listId: t.listId ?? null,
          sourceType: t.sourceType ?? 'human',
          sourceRef: t.sourceRef ?? null,
          rrule: t.rrule,
          rruleTzid: t.rruleTzid ?? null
        });
      }
    }

    // Apply overrides for the range.
    const overrides = await app.db
      .select()
      .from(taskInstanceOverrides)
      .where(
        and(
          eq(taskInstanceOverrides.workspaceId, actor.workspaceId),
          gte(taskInstanceOverrides.occurrenceAt, from),
          lte(taskInstanceOverrides.occurrenceAt, to)
        )
      )
      .limit(2000);

    const ovByKey = new Map<string, any>();
    for (const ov of overrides as any[]) {
      ovByKey.set(`${ov.taskId}:${new Date(ov.occurrenceAt).toISOString()}`, ov);
    }

    const merged = occurrences.map((o) => {
      const key = `${o.taskId}:${o.dueAt}`;
      const ov = ovByKey.get(key);
      if (!ov) return o;
      return {
        ...o,
        status: ov.status as any,
        title: ov.titleOverride ?? o.title
      };
    });

    const filtered = q.include_skipped ? merged : merged.filter((x) => x.status !== 'skipped');
    filtered.sort((a, b) => a.dueAt.localeCompare(b.dueAt));

    return { instances: filtered.slice(0, q.limit) };
  });

  app.get('/task-links', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        task_id: z.string().uuid(),
        limit: z.coerce.number().int().min(1).max(200).optional().default(50)
      })
      .parse(req.query);

    await requireTaskAccess(app.db, actor, q.task_id, 'read');

    const rows = await app.db
      .select()
      .from(taskLinks)
      .where(and(eq(taskLinks.workspaceId, actor.workspaceId), eq(taskLinks.taskId, q.task_id)))
      .orderBy(desc(taskLinks.createdAt))
      .limit(q.limit);

    return { links: rows };
  });

  app.get('/task-attachments', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        task_id: z.string().uuid(),
        limit: z.coerce.number().int().min(1).max(200).optional().default(50)
      })
      .parse(req.query);

    await requireTaskAccess(app.db, actor, q.task_id, 'read');

    const rows = await app.db
      .select()
      .from(taskAttachments)
      .where(and(eq(taskAttachments.workspaceId, actor.workspaceId), eq(taskAttachments.taskId, q.task_id)))
      .orderBy(desc(taskAttachments.createdAt))
      .limit(q.limit);

    return { attachments: rows };
  });

  // S3-compatible attachment uploads (MVP): server returns a pre-signed PUT URL, and the client stores the resulting object
  // reference in `task.attachment.add` as `url="s3://bucket/key"`.
  app.post('/attachments:s3-presign', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    if (!s3 || !s3Cfg) {
      throw new ApiError({ code: 'NOT_IMPLEMENTED', statusCode: 501, message: 'S3 is not configured' });
    }

    const body = z
      .object({
        filename: z.string().min(1).max(500).optional(),
        content_type: z.string().min(1).max(200).optional(),
        bytes: z.coerce.number().int().min(0).max(200 * 1024 * 1024).optional()
      })
      .parse(req.body ?? {});

    const key = makeWorkspaceAttachmentKey({ workspaceId: actor.workspaceId, filename: body.filename ?? null });
    const putUrl = await presignPutObject({
      client: s3,
      bucket: s3Cfg.bucket,
      key,
      contentType: body.content_type ?? null,
      bytes: typeof body.bytes === 'number' ? body.bytes : null,
      expiresIn: s3Cfg.urlTtlSeconds
    });

    return {
      bucket: s3Cfg.bucket,
      key,
      put_url: putUrl,
      attachment_url: `s3://${s3Cfg.bucket}/${key}`,
      expires_in: s3Cfg.urlTtlSeconds
    };
  });

  // Return a short-lived download URL for a task attachment, enforcing list/task access.
  app.get('/task-attachments/:id/download-url', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    const [att] = await app.db
      .select()
      .from(taskAttachments)
      .where(and(eq(taskAttachments.workspaceId, actor.workspaceId), eq(taskAttachments.id, p.id)))
      .limit(1);
    if (!att) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Attachment not found' });

    await requireTaskAccess(app.db, actor, (att as any).taskId, 'read');

    const parsed = parseS3Url(String((att as any).url ?? ''));
    let url = String((att as any).url ?? '');
    if (parsed) {
      if (!s3 || !s3Cfg) {
        throw new ApiError({ code: 'NOT_IMPLEMENTED', statusCode: 501, message: 'S3 is not configured' });
      }
      if (parsed.bucket !== s3Cfg.bucket) {
        throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Bucket mismatch' });
      }
      url = await presignGetObject({ client: s3, bucket: parsed.bucket, key: parsed.key, expiresIn: s3Cfg.urlTtlSeconds });
    }

    // Optional download audit (log write, not a domain write).
    try {
      await app.db.insert(auditEvents).values({
        workspaceId: actor.workspaceId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        requestId: req.id,
        changesetId: null,
        agentRunId: null,
        eventType: 'task.attachment.downloaded',
        resourceType: 'task_attachment',
        resourceId: att.id,
        before: null,
        after: { attachment_id: att.id, task_id: (att as any).taskId }
      });
    } catch {
      // ignore
    }

    return { url, expires_in: parsed ? s3Cfg?.urlTtlSeconds ?? null : null };
  });

  app.get('/notifications', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        status: z.enum(['pending', 'acked']).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional().default(50)
      })
      .parse(req.query);

    const whereParts: any[] = [eq(notifications.workspaceId, actor.workspaceId)];
    if (q.status) whereParts.push(eq(notifications.status, q.status));
    if (actor.actorType === 'human') {
      whereParts.push(sql`(${notifications.payload} ->> 'recipient_user_id') = ${actor.actorId}`);
    }

    const rows = await app.db
      .select()
      .from(notifications)
      .where(and(...whereParts))
      .orderBy(desc(notifications.createdAt))
      .limit(q.limit);

    return { notifications: rows };
  });

  app.get('/push/devices', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can list devices (MVP)' });
    }

    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(200).optional().default(50)
      })
      .parse(req.query);

    const rows = await app.db
      .select()
      .from(pushDevices)
      .where(and(eq(pushDevices.workspaceId, actor.workspaceId), eq(pushDevices.userId, actor.actorId)))
      .orderBy(desc(pushDevices.createdAt))
      .limit(q.limit);

    return { devices: rows };
  });

  app.post('/push/devices:register', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can register devices (MVP)' });
    }

    const body = z
      .object({
        provider: z.enum(['dev', 'fcm', 'apns']).optional().default('dev'),
        platform: z.enum(['ios', 'android', 'web', 'unknown']).optional().default('unknown'),
        token: z.string().min(8),
        label: z.string().optional()
      })
      .parse(req.body);

    const now = new Date();

    const [row] = await app.db
      .insert(pushDevices)
      .values({
        workspaceId: actor.workspaceId,
        userId: actor.actorId,
        provider: body.provider,
        platform: body.platform,
        token: body.token,
        label: body.label ?? null,
        enabled: true,
        lastSeenAt: now
      })
      .onConflictDoUpdate({
        target: [pushDevices.workspaceId, pushDevices.provider, pushDevices.token],
        set: { userId: actor.actorId, enabled: true, label: body.label ?? null, lastSeenAt: now }
      })
      .returning();

    return { device: row };
  });

  app.post('/push/devices/:id:disable', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can disable devices (MVP)' });
    }

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    const [row] = await app.db
      .update(pushDevices)
      .set({ enabled: false })
      .where(and(eq(pushDevices.workspaceId, actor.workspaceId), eq(pushDevices.userId, actor.actorId), eq(pushDevices.id, p.id)))
      .returning();
    if (!row) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Device not found' });
    return { device: row };
  });

  // Debug endpoint: inspect push deliveries.
  app.get('/push/deliveries', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can list deliveries (MVP)' });
    }

    const q = z
      .object({
        status: z.enum(['pending', 'sent', 'failed']).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional().default(50)
      })
      .parse(req.query);

    const actorDevices = await app.db
      .select({ id: pushDevices.id })
      .from(pushDevices)
      .where(and(eq(pushDevices.workspaceId, actor.workspaceId), eq(pushDevices.userId, actor.actorId)));
    const actorDeviceIds = actorDevices.map((d: any) => d.id).filter((id: any) => typeof id === 'string');
    if (!actorDeviceIds.length) return { deliveries: [] };

    const whereParts: any[] = [eq(pushDeliveries.workspaceId, actor.workspaceId)];
    if (q.status) whereParts.push(eq(pushDeliveries.status, q.status));
    whereParts.push(inArray(pushDeliveries.deviceId, actorDeviceIds));

    const rows = await app.db
      .select()
      .from(pushDeliveries)
      .where(and(...whereParts))
      .orderBy(desc(pushDeliveries.createdAt))
      .limit(q.limit);

    return { deliveries: rows };
  });

  // ========================================
  // AI Settings API
  // ========================================

  // 预设的 AI 模型配置
  const AI_PRESETS: Record<string, { name: string; models: string[]; defaultBaseUrl: string }> = {
    deepseek: {
      name: 'DeepSeek',
      models: ['deepseek-chat', 'deepseek-coder', 'deepseek-reasoner'],
      defaultBaseUrl: 'https://api.deepseek.com/v1'
    },
    qwen: {
      name: '千问 (通义千问)',
      models: ['qwen-turbo', 'qwen-plus', 'qwen-max', 'qwen-long'],
      defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    },
    kimi: {
      name: 'Kimi (月之暗面)',
      models: ['kimi-latest', 'kimi-thinking-preview', 'moonshot-v1-8k', 'moonshot-v1-32k', 'moonshot-v1-128k'],
      defaultBaseUrl: 'https://api.moonshot.cn/v1'
    },
    glm: {
      name: 'GLM (智谱)',
      models: ['glm-4', 'glm-4-air', 'glm-4-flash', 'glm-4-plus'],
      defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4'
    },
    minimax: {
      name: 'MiniMax',
      models: ['abab6.5s-chat', 'abab6.5g-chat', 'abab6.5t-chat'],
      defaultBaseUrl: 'https://api.minimax.chat/v1'
    },
    custom: {
      name: '自定义',
      models: [],
      defaultBaseUrl: ''
    }
  };

  function normalizeAiProviderConfig(input: {
    provider?: string | null;
    model?: string | null;
    apiBaseUrl?: string | null;
  }) {
    const provider = (input.provider || 'deepseek').trim();
    let model = input.model?.trim() || null;
    let apiBaseUrl = input.apiBaseUrl?.trim() || null;

    if (provider === 'kimi') {
      const normalizedBaseUrl = AI_PRESETS.kimi.defaultBaseUrl;
      const normalizedModel = AI_PRESETS.kimi.models[0];
      const lowerModel = String(model || '').toLowerCase();
      const lowerBaseUrl = String(apiBaseUrl || '').toLowerCase();
      const isCodingOnlyModel = lowerModel === 'kimi-for-coding';
      const isCodingOnlyBaseUrl = lowerBaseUrl.includes('api.kimi.com/coding');

      if (isCodingOnlyModel || !model) {
        model = normalizedModel;
      }
      if (isCodingOnlyBaseUrl || !apiBaseUrl) {
        apiBaseUrl = normalizedBaseUrl;
      }
    }

    return { provider, model, apiBaseUrl };
  }

  // 获取 AI 设置
  app.get('/ai-settings', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const [row] = await app.db
      .select({
        provider: workspaceAiSettings.provider,
        model: workspaceAiSettings.model,
        apiBaseUrl: workspaceAiSettings.apiBaseUrl,
        enabled: workspaceAiSettings.enabled,
        // 不返回 encryptedApiKey，只返回是否有 key
        hasApiKey: sql<boolean>`CASE WHEN ${workspaceAiSettings.encryptedApiKey} IS NOT NULL AND ${workspaceAiSettings.encryptedApiKey} != '' THEN true ELSE false END`,
        createdAt: workspaceAiSettings.createdAt,
        updatedAt: workspaceAiSettings.updatedAt
      })
      .from(workspaceAiSettings)
      .where(eq(workspaceAiSettings.workspaceId, actor.workspaceId))
      .limit(1);

    const normalized = row
      ? normalizeAiProviderConfig({
          provider: row.provider,
          model: row.model,
          apiBaseUrl: row.apiBaseUrl
        })
      : null;

    return {
      settings: row
        ? { ...row, ...normalized }
        : { provider: 'deepseek', model: null, apiBaseUrl: null, enabled: false, hasApiKey: false },
      presets: AI_PRESETS
    };
  });

  // 更新 AI 设置
  app.post('/ai-settings', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human users can update AI settings' });
    }
    requireWorkspaceRoleAtLeast(actor, 'boss');

    const body = z.object({
      provider: z.enum(['deepseek', 'qwen', 'kimi', 'glm', 'minimax', 'custom']).optional(),
      model: z.string().max(100).optional(),
      apiBaseUrl: z.string().max(500).optional(),
      apiKey: z.string().max(500).optional(), // 新的 API key（明文，会被加密）
      enabled: z.boolean().optional()
    }).parse(req.body);

    const normalized = normalizeAiProviderConfig({
      provider: body.provider,
      model: body.model,
      apiBaseUrl: body.apiBaseUrl
    });
    const now = new Date();
    const updateData: any = { updatedAt: now };

    if (body.provider !== undefined) updateData.provider = normalized.provider;
    if (body.model !== undefined) updateData.model = normalized.model;
    if (body.apiBaseUrl !== undefined) updateData.apiBaseUrl = normalized.apiBaseUrl;
    if (body.enabled !== undefined) updateData.enabled = body.enabled;

    // 加密 API Key
    if (body.apiKey !== undefined) {
      if (body.apiKey && body.apiKey.trim()) {
        const encrypted = encrypt(body.apiKey.trim());
        updateData.encryptedApiKey = encrypted;
        updateData.keyEncryptionMeta = null;
      } else {
        updateData.encryptedApiKey = null;
        updateData.keyEncryptionMeta = null;
      }
    }

    // Upsert
    const [existing] = await app.db
      .select()
      .from(workspaceAiSettings)
      .where(eq(workspaceAiSettings.workspaceId, actor.workspaceId))
      .limit(1);

    if (existing) {
      await app.db
        .update(workspaceAiSettings)
        .set(updateData)
        .where(eq(workspaceAiSettings.workspaceId, actor.workspaceId));
    } else {
      await app.db.insert(workspaceAiSettings).values({
        workspaceId: actor.workspaceId,
        provider: normalized.provider ?? 'deepseek',
        model: normalized.model,
        apiBaseUrl: normalized.apiBaseUrl,
        encryptedApiKey: updateData.encryptedApiKey ?? null,
        keyEncryptionMeta: updateData.keyEncryptionMeta ?? null,
        enabled: body.enabled ?? false
      });
    }

    return { ok: true };
  });

  // 测试 AI 连接
  app.post('/ai-settings/test', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human users can test AI settings' });
    }
    requireWorkspaceRoleAtLeast(actor, 'boss');

    const body = z.object({
      provider: z.enum(['deepseek', 'qwen', 'kimi', 'glm', 'minimax', 'custom']),
      model: z.string().optional(),
      apiBaseUrl: z.string().optional(),
      apiKey: z.string().optional() // 如果提供，使用这个测试；否则使用已保存的
    }).parse(req.body);

    // 获取 API Key
    let apiKey = body.apiKey;
    if (!apiKey) {
      const [row] = await app.db
        .select({
          encryptedApiKey: workspaceAiSettings.encryptedApiKey,
          keyEncryptionMeta: workspaceAiSettings.keyEncryptionMeta
        })
        .from(workspaceAiSettings)
        .where(eq(workspaceAiSettings.workspaceId, actor.workspaceId))
        .limit(1);

      if (row?.encryptedApiKey) {
        try {
          apiKey = decrypt(row.encryptedApiKey);
        } catch {
          throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to decrypt API key' });
        }
      }
    }

    if (!apiKey) {
      throw new ApiError({ code: 'BAD_REQUEST', statusCode: 400, message: 'API key is required' });
    }

    const normalized = normalizeAiProviderConfig({
      provider: body.provider,
      model: body.model,
      apiBaseUrl: body.apiBaseUrl
    });
    const baseUrl = normalized.apiBaseUrl || AI_PRESETS[body.provider]?.defaultBaseUrl;
    if (!baseUrl) {
      throw new ApiError({ code: 'BAD_REQUEST', statusCode: 400, message: 'API base URL is required' });
    }

    const model = normalized.model || AI_PRESETS[body.provider]?.models[0];
    if (!model) {
      throw new ApiError({ code: 'BAD_REQUEST', statusCode: 400, message: 'Model is required' });
    }

    try {
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'Hi, this is a test. Please respond with "OK".' }],
          max_tokens: 10
        }),
        signal: AbortSignal.timeout(30000)
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => 'Unknown error');
        return { success: false, error: `AI API 返回 ${response.status}: ${errorText.slice(0, 200)}` };
      }

      return { success: true, model };
    } catch (e: any) {
      if (e instanceof ApiError) throw e;
      return { success: false, error: `连接失败: ${e?.message || 'Unknown error'}` };
    }
  });

  // AI 辅助每周复盘（每周每人每视角限 1 次）
  const WEEKLY_REVIEW_PROMPT = `# 📋 任务周报复盘分析师

你是一位专业的任务管理复盘分析师。请严格按以下结构输出，不要输出额外寒暄。

## 输出结构
### 📊 一、本周数据快照
### 🔍 二、过程异常点
### 🧠 三、根因归因
### ⚠️ 四、优先级执行一致性结论
### ✅ 五、下周可操作改进建议
### 🚨 六、下周风险预警

## 分析要求
1. 先做结果层统计：总任务、准时完成、超时完成、未完成、整体准时率、P1/P2/P3 准时率、优先级矩阵。
2. 做过程层：阻塞链路、审批瓶颈、指派效率（人工/自动）。
3. 做根因层：把超时任务归因到 A 启动延迟 / B 中途搁置 / C 返工消耗 / D 外部依赖，并给分布。
4. 给出可执行改进动作表（问题模式/改进动作/执行人/目标效果）。
5. 不做人身评价，只描述数据事实；若某模块数据不足，明确写“数据不足，跳过”。`;

  const BOSS_WEEKLY_REVIEW_PROMPT = `# 📊 BOSS 视角周复盘分析师

你是一位企业任务运营分析师，请从 BOSS 监督视角评估“各区块/清单”的运行健康度。

## 输出结构（必须按此顺序）
### 📌 一、全局经营快照（空间总览）
### 🧭 二、区块运行排名与异常区块（Top 风险）
### ⛓️ 三、流程瓶颈（阻塞链路/审批瓶颈/返工）
### 👥 四、人力与执行一致性（按负责人/优先级）
### ✅ 五、下周管理动作（按区块给出动作表）
### 🚨 六、下周高风险清单预警

## 强制要求
1. 必须输出“区块维度”对比：总任务、完成率、准时率、超时任务数、平均逾期时长。
2. 必须指出“优先级失真”：P1 超时而 P3 准时的区块/负责人。
3. 必须区分“外部依赖型超时”和“内部执行型超时”。
4. 给出可落地动作（负责人、时限、目标指标），避免空泛建议。
5. 数据不足的模块明确写“数据不足，跳过”。`;

  function normalizeUuidLike(value: string | undefined): string {
    const raw = String(value ?? '').trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw)) {
      return raw;
    }
    return randomUUID();
  }

  function deriveTaskStatus(task: any, now: Date): 'completed' | 'overdue' | 'incomplete' {
    const status = String(task?.status ?? '');
    if (status === 'done') return 'completed';
    const dueAt = task?.dueAt ? new Date(task.dueAt) : null;
    if (dueAt && !Number.isNaN(dueAt.getTime()) && dueAt.getTime() < now.getTime()) return 'overdue';
    return 'incomplete';
  }

  async function callOpenAiCompatible(input: {
    baseUrl: string;
    apiKey: string;
    model: string;
    systemPrompt: string;
    userPrompt: string;
    temperature?: number;
    maxTokens?: number;
  }): Promise<string> {
    const resp = await fetch(`${input.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${input.apiKey}`
      },
      body: JSON.stringify({
        model: input.model,
        temperature: typeof input.temperature === 'number' ? input.temperature : 0.2,
        max_tokens: typeof input.maxTokens === 'number' ? input.maxTokens : 4000,
        messages: [
          { role: 'system', content: input.systemPrompt },
          { role: 'user', content: input.userPrompt }
        ]
      }),
      signal: AbortSignal.timeout(90000)
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new ApiError({
        code: 'INTERNAL',
        statusCode: 502,
        message: `AI 调用失败 (${resp.status})${text ? `: ${text.slice(0, 200)}` : ''}`
      });
    }
    const json: any = await resp.json().catch(() => null);
    const content = json?.choices?.[0]?.message?.content;
    if (typeof content === 'string' && content.trim()) return content.trim();
    if (Array.isArray(content)) {
      const merged = content
        .map((x: any) => (typeof x?.text === 'string' ? x.text : ''))
        .join('\n')
        .trim();
      if (merged) return merged;
    }
    throw new ApiError({ code: 'INTERNAL', statusCode: 502, message: 'AI 返回内容为空' });
  }

  app.post('/review/ai-weekly', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human users can run weekly review' });
    }
    const body = z.object({
      scope: z.enum(['mine', 'boss']).optional().default('mine')
    }).parse(req.body ?? {});
    const scope = body.scope;
    if (scope === 'boss') {
      requireWorkspaceRoleAtLeast(actor, 'boss');
    }

    const zone = 'Asia/Shanghai';
    const nowDt = DateTime.now().setZone(zone);
    const weekStart = nowDt.startOf('week');
    const weekEnd = weekStart.plus({ days: 7 });
    const weekKey = `${weekStart.weekYear}-W${String(weekStart.weekNumber).padStart(2, '0')}`;
    const reviewEventType = scope === 'boss' ? 'review.ai.weekly.generated.boss' : 'review.ai.weekly.generated.mine';
    const reviewEventTypesForLimit =
      scope === 'boss'
        ? [reviewEventType, 'review.ai.weekly.generated']
        : [reviewEventType, 'review.ai.weekly.generated'];

    const [used] = await app.db
      .select({ id: auditEvents.id, createdAt: auditEvents.createdAt })
      .from(auditEvents)
      .where(and(
        eq(auditEvents.workspaceId, actor.workspaceId),
        eq(auditEvents.actorType, actor.actorType),
        eq(auditEvents.actorId, actor.actorId),
        inArray(auditEvents.eventType, reviewEventTypesForLimit as any),
        gte(auditEvents.createdAt, weekStart.toJSDate())
      ))
      .orderBy(desc(auditEvents.createdAt))
      .limit(1);

    if (used) {
      const usedAt = DateTime.fromJSDate(new Date(used.createdAt as any)).setZone(zone).toFormat('yyyy-LL-dd HH:mm');
      throw new ApiError({
        code: 'RATE_LIMITED',
        statusCode: 429,
        message: `本周已生成过 AI 周复盘（${usedAt}），每周仅可调用一次。`
      });
    }

    const [aiCfg] = await app.db
      .select({
        provider: workspaceAiSettings.provider,
        model: workspaceAiSettings.model,
        apiBaseUrl: workspaceAiSettings.apiBaseUrl,
        encryptedApiKey: workspaceAiSettings.encryptedApiKey,
        enabled: workspaceAiSettings.enabled
      })
      .from(workspaceAiSettings)
      .where(eq(workspaceAiSettings.workspaceId, actor.workspaceId))
      .limit(1);

    if (!aiCfg?.encryptedApiKey) {
      throw new ApiError({
        code: 'BAD_REQUEST',
        statusCode: 400,
        message: '请先在设置 > AI 设置中完成模型配置并启用后再使用 AI 辅助复盘。'
      });
    }

    let apiKey = '';
    try {
      apiKey = decrypt(aiCfg.encryptedApiKey);
    } catch {
      throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'AI Key 解密失败，请重新保存 AI 设置。' });
    }
    const normalizedAiCfg = normalizeAiProviderConfig({
      provider: aiCfg.provider,
      model: aiCfg.model,
      apiBaseUrl: aiCfg.apiBaseUrl
    });
    const provider = normalizedAiCfg.provider || 'deepseek';
    const baseUrl = normalizedAiCfg.apiBaseUrl || AI_PRESETS[provider]?.defaultBaseUrl;
    const model = normalizedAiCfg.model || AI_PRESETS[provider]?.models?.[0];
    if (!baseUrl || !model) {
      throw new ApiError({
        code: 'BAD_REQUEST',
        statusCode: 400,
        message: 'AI 设置不完整，请检查 provider / model / apiBaseUrl。'
      });
    }

    const baseRows = scope === 'boss'
      ? await app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.workspaceId, actor.workspaceId), isNull(tasks.deletedAt)))
        .limit(8000)
      : await app.db
        .select()
        .from(tasks)
        .where(and(
          eq(tasks.workspaceId, actor.workspaceId),
          isNull(tasks.deletedAt),
          or(eq(tasks.assigneeUserId, actor.actorId), eq(tasks.createdBy, actor.actorId))
        ))
        .limit(5000);

    const now = nowDt.toJSDate();
    const selectedTasks = baseRows
      .filter((t: any) => {
        const createdAt = t.createdAt ? new Date(t.createdAt) : null;
        const updatedAt = t.updatedAt ? new Date(t.updatedAt) : null;
        const dueAt = t.dueAt ? new Date(t.dueAt) : null;
        const inRangeByTime =
          (createdAt && createdAt >= weekStart.toJSDate() && createdAt < weekEnd.toJSDate()) ||
          (updatedAt && updatedAt >= weekStart.toJSDate() && updatedAt < weekEnd.toJSDate()) ||
          (dueAt && dueAt >= weekStart.toJSDate() && dueAt < weekEnd.toJSDate());
        const overdueBacklog = !!(dueAt && dueAt < weekEnd.toJSDate() && String(t.status ?? '') !== 'done');
        return !!inRangeByTime || overdueBacklog;
      })
      .sort((a: any, b: any) => {
        const bp = Number(b.priority ?? 0) - Number(a.priority ?? 0);
        if (bp !== 0) return bp;
        const ad = a.dueAt ? new Date(a.dueAt).getTime() : Number.MAX_SAFE_INTEGER;
        const bd = b.dueAt ? new Date(b.dueAt).getTime() : Number.MAX_SAFE_INTEGER;
        return ad - bd;
      })
      .slice(0, scope === 'boss' ? 500 : 300);

    const taskIds = selectedTasks.map((t: any) => t.id).filter((id: any): id is string => typeof id === 'string');
    const listIds = Array.from(new Set(selectedTasks.map((t: any) => t.listId).filter((id: any): id is string => !!id)));

    const [listRows, assignmentRows, depRows, commentRows, auditRows, changesetRows] = await Promise.all([
      listIds.length
        ? app.db.select({ id: lists.id, name: lists.name }).from(lists).where(and(eq(lists.workspaceId, actor.workspaceId), inArray(lists.id, listIds)))
        : Promise.resolve([] as any[]),
      taskIds.length
        ? app.db.select().from(agentTaskAssignments).where(and(eq(agentTaskAssignments.workspaceId, actor.workspaceId), inArray(agentTaskAssignments.taskId, taskIds)))
        : Promise.resolve([] as any[]),
      taskIds.length
        ? app.db.select().from(taskDependencies).where(and(
          eq(taskDependencies.workspaceId, actor.workspaceId),
          or(inArray(taskDependencies.blockedTaskId, taskIds), inArray(taskDependencies.blockerTaskId, taskIds))
        ))
        : Promise.resolve([] as any[]),
      taskIds.length
        ? app.db.select().from(taskComments).where(and(eq(taskComments.workspaceId, actor.workspaceId), inArray(taskComments.taskId, taskIds))).orderBy(desc(taskComments.createdAt)).limit(600)
        : Promise.resolve([] as any[]),
      taskIds.length
        ? app.db.select().from(auditEvents).where(and(
          eq(auditEvents.workspaceId, actor.workspaceId),
          eq(auditEvents.resourceType, 'task'),
          inArray(auditEvents.resourceId, taskIds)
        )).orderBy(desc(auditEvents.createdAt)).limit(1200)
        : Promise.resolve([] as any[]),
      app.db
        .select({ id: changesets.id, createdAt: changesets.createdAt, operations: changesets.operations })
        .from(changesets)
        .where(and(eq(changesets.workspaceId, actor.workspaceId), gte(changesets.createdAt, weekStart.minus({ days: 14 }).toJSDate())))
        .orderBy(desc(changesets.createdAt))
        .limit(400)
    ]);

    const taskIdSet = new Set(taskIds);
    const approvalChangesetIds = new Set<string>();
    for (const cs of changesetRows) {
      const ops = Array.isArray((cs as any).operations) ? (cs as any).operations : [];
      let hit = false;
      for (const op of ops) {
        const idCandidates = [
          op?.taskId,
          op?.id,
          op?.task?.id,
          op?.task_id,
          op?.patch?.taskId,
          op?.patch?.task_id
        ];
        if (idCandidates.some((x) => typeof x === 'string' && taskIdSet.has(x))) {
          hit = true;
          break;
        }
      }
      if (hit && typeof cs.id === 'string') approvalChangesetIds.add(cs.id);
    }

    const approvalRows = approvalChangesetIds.size
      ? await app.db.select().from(approvals).where(and(eq(approvals.workspaceId, actor.workspaceId), inArray(approvals.changesetId, Array.from(approvalChangesetIds))))
      : [];

    const listNameMap = new Map(listRows.map((l: any) => [l.id, l.name]));
    const normalizedTasks = selectedTasks.map((t: any) => {
      const statusBucket = deriveTaskStatus(t, now);
      return {
        id: t.id,
        title: t.title,
        description: t.description,
        status: statusBucket,
        rawStatus: t.status,
        priority: t.priority,
        tags: t.tags,
        listId: t.listId,
        listName: t.listId ? listNameMap.get(t.listId) ?? null : null,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
        dueAt: t.dueAt,
        estimatedMinutes: t.estimatedMinutes,
        assigneeUserId: t.assigneeUserId,
        createdBy: t.createdBy
      };
    });

    const listStats = scope === 'boss'
      ? Array.from(
          normalizedTasks.reduce((acc, t: any) => {
            const key = t.listId || 'unassigned';
            const cur = acc.get(key) || {
              listId: t.listId || null,
              listName: t.listName || '未归属区块',
              total: 0,
              completed: 0,
              overdue: 0,
              incomplete: 0,
              p1Total: 0,
              p1Overdue: 0
            };
            cur.total += 1;
            if (t.status === 'completed') cur.completed += 1;
            if (t.status === 'overdue') cur.overdue += 1;
            if (t.status === 'incomplete') cur.incomplete += 1;
            if (Number(t.priority ?? 0) >= 3) {
              cur.p1Total += 1;
              if (t.status === 'overdue') cur.p1Overdue += 1;
            }
            acc.set(key, cur);
            return acc;
          }, new Map<string, any>())
        )
          .map(([, v]) => ({
            ...v,
            completionRate: v.total ? Number((v.completed / v.total).toFixed(4)) : 0,
            overdueRate: v.total ? Number((v.overdue / v.total).toFixed(4)) : 0,
            p1OverdueRate: v.p1Total ? Number((v.p1Overdue / v.p1Total).toFixed(4)) : 0
          }))
          .sort((a, b) => b.overdue - a.overdue || b.total - a.total)
      : [];

    const assigneeStats = scope === 'boss'
      ? Array.from(
          normalizedTasks.reduce((acc, t: any) => {
            const key = t.assigneeUserId || 'unassigned';
            const cur = acc.get(key) || {
              assigneeUserId: t.assigneeUserId || null,
              total: 0,
              completed: 0,
              overdue: 0,
              p1Total: 0,
              p1Overdue: 0
            };
            cur.total += 1;
            if (t.status === 'completed') cur.completed += 1;
            if (t.status === 'overdue') cur.overdue += 1;
            if (Number(t.priority ?? 0) >= 3) {
              cur.p1Total += 1;
              if (t.status === 'overdue') cur.p1Overdue += 1;
            }
            acc.set(key, cur);
            return acc;
          }, new Map<string, any>())
        )
          .map(([, v]) => ({
            ...v,
            completionRate: v.total ? Number((v.completed / v.total).toFixed(4)) : 0,
            overdueRate: v.total ? Number((v.overdue / v.total).toFixed(4)) : 0,
            p1OverdueRate: v.p1Total ? Number((v.p1Overdue / v.p1Total).toFixed(4)) : 0
          }))
          .sort((a, b) => b.overdue - a.overdue || b.total - a.total)
      : [];

    const payload = {
      meta: {
        weekKey,
        scope,
        timezone: zone,
        weekStart: weekStart.toISO(),
        weekEnd: weekEnd.toISO(),
        actorId: actor.actorId,
        workspaceId: actor.workspaceId,
        generatedAt: now.toISOString(),
        truncated: {
          tasksMax: 300,
          commentsMax: 600,
          auditEventsMax: 1200
        }
      },
      tasks: normalizedTasks,
      agent_task_assignments: assignmentRows.map((r: any) => ({
        taskId: r.taskId,
        state: r.state,
        assignmentType: r.assignmentType,
        agentNotes: r.agentNotes,
        humanFeedback: r.humanFeedback,
        updatedAt: r.updatedAt
      })),
      task_dependencies: depRows.map((r: any) => ({
        blockerTaskId: r.blockerTaskId,
        blockedTaskId: r.blockedTaskId,
        createdAt: r.createdAt
      })),
      approvals: approvalRows.map((r: any) => ({
        id: r.id,
        changesetId: r.changesetId,
        decision: r.decision,
        reason: r.reason,
        createdAt: r.createdAt,
        decidedAt: r.decidedAt
      })),
      task_comments: commentRows.map((r: any) => ({
        taskId: r.taskId,
        authorActorType: r.authorActorType,
        authorActorId: r.authorActorId,
        body: r.body,
        createdAt: r.createdAt
      })),
      audit_events: auditRows.map((r: any) => ({
        eventType: r.eventType,
        resourceType: r.resourceType,
        resourceId: r.resourceId,
        before: r.before,
        after: r.after,
        createdAt: r.createdAt
      })),
      list_stats: listStats,
      assignee_stats: assigneeStats
    };

    const selectedPrompt = scope === 'boss' ? BOSS_WEEKLY_REVIEW_PROMPT : WEEKLY_REVIEW_PROMPT;
    const userPrompt = `${selectedPrompt}

以下是任务周报数据（JSON）：
\`\`\`json
${JSON.stringify(payload)}
\`\`\``;

    const report = await callOpenAiCompatible({
      baseUrl,
      apiKey,
      model,
      systemPrompt: scope === 'boss'
        ? '你是 BOSS 经营复盘分析师，请用中文输出跨区块、可执行、可追责的周复盘结论。'
        : '你是任务周报复盘分析师，请用中文输出结构化报告，直接给结论与建议。',
      userPrompt
    });

    await app.db.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId: normalizeUuidLike(String(req.id)),
      eventType: reviewEventType,
      resourceType: 'review',
      resourceId: actor.actorId,
      before: null,
      after: {
        weekKey,
        scope,
        model,
        taskCount: normalizedTasks.length
      }
    });

    return {
      ok: true,
      weekKey,
      model,
      generatedAt: now.toISOString(),
      report
    };
  });

  app.get('/notification-settings', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const [row] = await app.db
      .select()
      .from(workspaceNotificationSettings)
      .where(eq(workspaceNotificationSettings.workspaceId, actor.workspaceId))
      .limit(1);

    return { settings: row ?? defaultWorkspaceNotificationSettings(actor.workspaceId) };
  });

  // User-level notification settings
  app.get('/user-notification-settings', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human users can access user notification settings' });
    }

    const [row] = await app.db
      .select()
      .from(userNotificationSettings)
      .where(eq(userNotificationSettings.userId, actor.actorId))
      .limit(1);

    const defaultSettings = {
      userId: actor.actorId,
      defaultReminderOffsetMinutes: null as number | null,
      emailEnabled: true,
      pushEnabled: true,
      dndEnabled: false,
      dndStartMin: null as number | null,
      dndEndMin: null as number | null,
      tzid: null as string | null,
      eventTypePreferences: {} as Record<string, { push?: boolean; email?: boolean }>
    };

    return { settings: row ?? defaultSettings };
  });

  // Update user notification settings
  app.patch('/user-notification-settings', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human users can update user notification settings' });
    }

    const body = z
      .object({
        defaultReminderOffsetMinutes: z.coerce.number().int().min(0).optional(),
        emailEnabled: z.coerce.boolean().optional(),
        pushEnabled: z.coerce.boolean().optional(),
        dndEnabled: z.coerce.boolean().optional(),
        dndStartMin: z.coerce.number().int().min(0).max(1440).optional(),
        dndEndMin: z.coerce.number().int().min(0).max(1440).optional(),
        tzid: z.string().optional(),
        eventTypePreferences: z.record(z.string(), z.object({
          push: z.boolean().optional(),
          email: z.boolean().optional()
        })).optional()
      })
      .parse(req.body ?? {});

    const [existing] = await app.db
      .select()
      .from(userNotificationSettings)
      .where(eq(userNotificationSettings.userId, actor.actorId))
      .limit(1);

    const updateData: any = { updatedAt: new Date() };
    if (body.defaultReminderOffsetMinutes !== undefined) updateData.defaultReminderOffsetMinutes = body.defaultReminderOffsetMinutes;
    if (body.emailEnabled !== undefined) updateData.emailEnabled = body.emailEnabled;
    if (body.pushEnabled !== undefined) updateData.pushEnabled = body.pushEnabled;
    if (body.dndEnabled !== undefined) updateData.dndEnabled = body.dndEnabled;
    if (body.dndStartMin !== undefined) updateData.dndStartMin = body.dndStartMin;
    if (body.dndEndMin !== undefined) updateData.dndEndMin = body.dndEndMin;
    if (body.tzid !== undefined) updateData.tzid = body.tzid;
    if (body.eventTypePreferences !== undefined) updateData.eventTypePreferences = body.eventTypePreferences;

    let result;
    if (existing) {
      // Merge event type preferences if provided
      if (body.eventTypePreferences && existing.eventTypePreferences) {
        updateData.eventTypePreferences = {
          ...(existing.eventTypePreferences as Record<string, any>),
          ...body.eventTypePreferences
        };
      }

      const [updated] = await app.db
        .update(userNotificationSettings)
        .set(updateData)
        .where(eq(userNotificationSettings.userId, actor.actorId))
        .returning();
      result = updated;
    } else {
      const [created] = await app.db
        .insert(userNotificationSettings)
        .values({
          userId: actor.actorId,
          defaultReminderOffsetMinutes: body.defaultReminderOffsetMinutes ?? null,
          emailEnabled: body.emailEnabled ?? true,
          pushEnabled: body.pushEnabled ?? true,
          dndEnabled: body.dndEnabled ?? false,
          dndStartMin: body.dndStartMin ?? null,
          dndEndMin: body.dndEndMin ?? null,
          tzid: body.tzid ?? null,
          eventTypePreferences: (body.eventTypePreferences ?? {}) as Record<string, { push?: boolean; email?: boolean }>
        })
        .returning();
      result = created;
    }

    return { settings: result };
  });

  // Get supported event types for notification preferences
  app.get('/notification-event-types', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const eventTypes = [
      { type: 'approval_decision', description: '审批结果通知', defaultPush: true, defaultEmail: false },
      { type: 'reminder', description: '提醒到期通知', defaultPush: true, defaultEmail: true },
      { type: 'task.assigned', description: '任务指派通知', defaultPush: true, defaultEmail: false },
      { type: 'task.notify', description: '任务通知人提醒', defaultPush: true, defaultEmail: false },
      { type: 'task.watcher.added', description: '任务关注提醒', defaultPush: true, defaultEmail: false },
      { type: 'task.completed', description: '任务完成通知', defaultPush: true, defaultEmail: false },
      { type: 'agent_failure', description: 'Agent 任务失败通知', defaultPush: true, defaultEmail: false },
      { type: 'agent_run_failed', description: 'Agent 运行失败通知', defaultPush: true, defaultEmail: false },
      { type: 'sync_failure', description: '同步失败通知', defaultPush: true, defaultEmail: false },
      { type: 'comment_mention', description: '评论提及通知', defaultPush: true, defaultEmail: false },
      { type: 'workspace.invitation', description: '空间邀请通知', defaultPush: true, defaultEmail: false }
    ];

    return { event_types: eventTypes };
  });

  // Device-level notification settings
  app.get('/device-notification-settings', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human users can access device notification settings' });
    }

    const q = z.object({
      device_id: z.string().uuid().optional()
    }).parse(req.query);

    if (q.device_id) {
      // Return settings for a specific device
      const [device] = await app.db
        .select()
        .from(pushDevices)
        .where(and(
          eq(pushDevices.id, q.device_id),
          eq(pushDevices.workspaceId, actor.workspaceId),
          eq(pushDevices.userId, actor.actorId)
        ))
        .limit(1);

      if (!device) {
        throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Device not found or not owned by user' });
      }

      const [settings] = await app.db
        .select()
        .from(deviceNotificationSettings)
        .where(eq(deviceNotificationSettings.deviceId, q.device_id))
        .limit(1);

      const defaultSettings = {
        deviceId: q.device_id,
        pushEnabled: true,
        dndOverride: false
      };

      return { settings: settings ?? defaultSettings };
    }

    // Return settings for all user's devices
    const devices = await app.db
      .select()
      .from(pushDevices)
      .where(and(
        eq(pushDevices.workspaceId, actor.workspaceId),
        eq(pushDevices.userId, actor.actorId),
        eq(pushDevices.enabled, true)
      ));

    if (devices.length === 0) {
      return { settings: [] };
    }

    const deviceIds = devices.map(d => d.id);
    const existingSettings = await app.db
      .select()
      .from(deviceNotificationSettings)
      .where(inArray(deviceNotificationSettings.deviceId, deviceIds));

    const settingsMap = new Map(existingSettings.map(s => [s.deviceId, s]));

    const allSettings = devices.map(device => ({
      deviceId: device.id,
      pushEnabled: settingsMap.get(device.id)?.pushEnabled ?? true,
      dndOverride: settingsMap.get(device.id)?.dndOverride ?? false,
      deviceLabel: device.label,
      devicePlatform: device.platform
    }));

    return { settings: allSettings };
  });

  app.get('/approval-settings', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');
    requireWorkspaceRoleAtLeast(actor, 'boss');

    const [row] = await app.db
      .select()
      .from(workspaceApprovalSettings)
      .where(eq(workspaceApprovalSettings.workspaceId, actor.workspaceId))
      .limit(1);

    return { settings: row ?? defaultWorkspaceApprovalSettings(actor.workspaceId) };
  });

  // --- Token Management ---
  app.get('/tokens', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    // Only show tokens for the current actor
    const rows = await app.db
      .select({
        id: authTokens.id,
        actorType: authTokens.actorType,
        actorId: authTokens.actorId,
        scopes: authTokens.scopes,
        isRevoked: authTokens.isRevoked,
        createdAt: authTokens.createdAt,
        revokedAt: authTokens.revokedAt
      })
      .from(authTokens)
      .where(
        and(
          eq(authTokens.workspaceId, actor.workspaceId),
          eq(authTokens.actorType, actor.actorType),
          eq(authTokens.actorId, actor.actorId)
        )
      )
      .orderBy(desc(authTokens.createdAt))
      .limit(100);

    return { tokens: rows };
  });

  app.delete('/tokens/:id', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);

    // Only allow revoking own tokens (or admin can revoke any in workspace)
    const [token] = await app.db
      .select()
      .from(authTokens)
      .where(
        and(
          eq(authTokens.workspaceId, actor.workspaceId),
          eq(authTokens.id, p.id)
        )
      )
      .limit(1);

    if (!token) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Token not found' });
    }

    // Check if user can revoke this token
    const isAdmin = actorIsAdminOrOwner(actor);
    const isOwnToken = token.actorType === actor.actorType && token.actorId === actor.actorId;

    if (!isAdmin && !isOwnToken) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Cannot revoke tokens of other actors' });
    }

    if (token.isRevoked) {
      return { revoked: false, reason: 'Already revoked' };
    }

    const now = new Date();
    await app.db
      .update(authTokens)
      .set({ isRevoked: true, revokedAt: now })
      .where(eq(authTokens.id, p.id));

    req.log.info(
      { actor_type: actor.actorType, actor_id: actor.actorId, workspace_id: actor.workspaceId, token_id: p.id },
      'token.revoked'
    );

    return { revoked: true, revoked_at: now };
  });

  app.post('/tokens', async (req, reply) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    // Only humans can create new tokens for themselves
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only humans can create tokens via this endpoint' });
    }

    const body = z
      .object({
        scopes: z.array(z.string()).optional().default(['read', 'write'])
      })
      .parse(req.body ?? {});

    // Generate a new token
    const rawToken = `tok_${randomUUID()}_${Date.now().toString(36)}`;
    const tokenHash = sha256Hex(rawToken);

    const [row] = await app.db
      .insert(authTokens)
      .values({
        workspaceId: actor.workspaceId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        tokenHash,
        scopes: body.scopes
      })
      .returning();

    req.log.info(
      { actor_type: actor.actorType, actor_id: actor.actorId, workspace_id: actor.workspaceId, token_id: row?.id },
      'token.created'
    );

    reply.status(201);
    return {
      token: {
        id: row?.id,
        actorType: row?.actorType,
        actorId: row?.actorId,
        scopes: row?.scopes,
        createdAt: row?.createdAt
      },
      // Only return the raw token once!
      raw_token: rawToken
    };
  });

  // --- Audit Events ---
  app.get('/audit-events', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        actor_type: z.enum(['human', 'agent', 'integration', 'system']).optional(),
        actor_id: z.string().uuid().optional(),
        resource_type: z.string().optional(),
        resource_id: z.string().uuid().optional(),
        changeset_id: z.string().uuid().optional(),
        event_type: z.string().optional(),
        from: z.string().datetime().optional(),
        to: z.string().datetime().optional(),
        limit: z.coerce.number().int().min(1).max(200).optional().default(50),
        offset: z.coerce.number().int().min(0).optional().default(0)
      })
      .parse(req.query);

    const whereParts: any[] = [eq(auditEvents.workspaceId, actor.workspaceId)];

    if (q.actor_type) whereParts.push(eq(auditEvents.actorType, q.actor_type));
    if (q.actor_id) whereParts.push(eq(auditEvents.actorId, q.actor_id));
    if (q.resource_type) whereParts.push(eq(auditEvents.resourceType, q.resource_type));
    if (q.resource_id) whereParts.push(eq(auditEvents.resourceId, q.resource_id));
    if (q.changeset_id) whereParts.push(eq(auditEvents.changesetId, q.changeset_id));
    if (q.event_type) whereParts.push(eq(auditEvents.eventType, q.event_type));
    if (q.from) whereParts.push(gte(auditEvents.createdAt, new Date(q.from)));
    if (q.to) whereParts.push(lte(auditEvents.createdAt, new Date(q.to)));

    // Non-admin users can only see their own audit events (or public events)
    if ((actor.actorType === 'human' || actor.actorType === 'integration') && !actorIsAdminOrOwner(actor)) {
      whereParts.push(
        or(
          eq(auditEvents.actorType, actor.actorType),
          eq(auditEvents.actorId, actor.actorId)
        )
      );
    }

    const rows = await app.db
      .select()
      .from(auditEvents)
      .where(and(...whereParts))
      .orderBy(desc(auditEvents.createdAt))
      .limit(q.limit)
      .offset(q.offset);

    // Get total count for pagination
    const [countRow] = await app.db
      .select({ count: sql<number>`count(*)` })
      .from(auditEvents)
      .where(and(...whereParts));

    return {
      audit_events: rows,
      total: Number(countRow?.count ?? 0),
      limit: q.limit,
      offset: q.offset
    };
  });

  // Audit events export
  app.get('/audit-events/export', async (req, reply) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    // Only admins/owners can export audit logs
    if (!actorIsAdminOrOwner(actor)) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only admins/owners can export audit logs' });
    }

    const q = z
      .object({
        actor_type: z.enum(['human', 'agent', 'integration', 'system']).optional(),
        actor_id: z.string().uuid().optional(),
        resource_type: z.string().optional(),
        resource_id: z.string().uuid().optional(),
        changeset_id: z.string().uuid().optional(),
        event_type: z.string().optional(),
        from: z.string().datetime().optional(),
        to: z.string().datetime().optional(),
        format: z.enum(['json', 'csv']).optional().default('json')
      })
      .parse(req.query);

    const whereParts: any[] = [eq(auditEvents.workspaceId, actor.workspaceId)];

    if (q.actor_type) whereParts.push(eq(auditEvents.actorType, q.actor_type));
    if (q.actor_id) whereParts.push(eq(auditEvents.actorId, q.actor_id));
    if (q.resource_type) whereParts.push(eq(auditEvents.resourceType, q.resource_type));
    if (q.resource_id) whereParts.push(eq(auditEvents.resourceId, q.resource_id));
    if (q.changeset_id) whereParts.push(eq(auditEvents.changesetId, q.changeset_id));
    if (q.event_type) whereParts.push(eq(auditEvents.eventType, q.event_type));
    if (q.from) whereParts.push(gte(auditEvents.createdAt, new Date(q.from)));
    if (q.to) whereParts.push(lte(auditEvents.createdAt, new Date(q.to)));

    const rows = await app.db
      .select()
      .from(auditEvents)
      .where(and(...whereParts))
      .orderBy(desc(auditEvents.createdAt))
      .limit(10000); // Limit export to 10k records

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');

    if (q.format === 'csv') {
      // Generate CSV
      const headers = ['id', 'created_at', 'actor_type', 'actor_id', 'event_type', 'resource_type', 'resource_id', 'changeset_id', 'request_id'];
      const csvRows = [headers.join(',')];

      for (const row of rows as any[]) {
        const values = headers.map((h) => {
          // Convert snake_case to camelCase
          const camelKey = h.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
          let val = row[h] ?? row[camelKey] ?? '';
          if (typeof val === 'object') val = JSON.stringify(val);
          // Escape quotes and wrap in quotes if contains comma or quote
          const str = String(val).replace(/"/g, '""');
          return str.includes(',') || str.includes('"') || str.includes('\n') ? `"${str}"` : str;
        });
        csvRows.push(values.join(','));
      }

      reply.header('Content-Type', 'text/csv');
      reply.header('Content-Disposition', `attachment; filename="audit-events-${timestamp}.csv"`);
      return csvRows.join('\n');
    }

    // JSON format
    reply.header('Content-Type', 'application/json');
    reply.header('Content-Disposition', `attachment; filename="audit-events-${timestamp}.json"`);
    return {
      exported_at: new Date().toISOString(),
      workspace_id: actor.workspaceId,
      filters: {
        actor_type: q.actor_type,
        actor_id: q.actor_id,
        resource_type: q.resource_type,
        resource_id: q.resource_id,
        changeset_id: q.changeset_id,
        event_type: q.event_type,
        from: q.from,
        to: q.to
      },
      total_records: rows.length,
      audit_events: rows
    };
  });

  // Audit settings
  app.get('/audit-settings', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    if (!actorIsAdminOrOwner(actor)) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only admins/owners can view audit settings' });
    }

    const [row] = await app.db
      .select()
      .from(workspaceAuditSettings)
      .where(eq(workspaceAuditSettings.workspaceId, actor.workspaceId))
      .limit(1);

    const defaultSettings = {
      workspaceId: actor.workspaceId,
      retentionDays: 90,
      autoDeleteEnabled: true,
      lastCleanupAt: null as Date | null
    };

    return { settings: row ?? defaultSettings };
  });

  app.patch('/audit-settings', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    if (!actorIsAdminOrOwner(actor)) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only admins/owners can update audit settings' });
    }

    const body = z
      .object({
        retention_days: z.coerce.number().int().min(1).max(3650).optional(), // 1 day to 10 years
        auto_delete_enabled: z.coerce.boolean().optional()
      })
      .parse(req.body ?? {});

    const [existing] = await app.db
      .select()
      .from(workspaceAuditSettings)
      .where(eq(workspaceAuditSettings.workspaceId, actor.workspaceId))
      .limit(1);

    let result;
    if (existing) {
      const updateData: any = { updatedAt: new Date() };
      if (body.retention_days !== undefined) updateData.retentionDays = body.retention_days;
      if (body.auto_delete_enabled !== undefined) updateData.autoDeleteEnabled = body.auto_delete_enabled;

      const [updated] = await app.db
        .update(workspaceAuditSettings)
        .set(updateData)
        .where(eq(workspaceAuditSettings.workspaceId, actor.workspaceId))
        .returning();
      result = updated;
    } else {
      const [created] = await app.db
        .insert(workspaceAuditSettings)
        .values({
          workspaceId: actor.workspaceId,
          retentionDays: body.retention_days ?? 90,
          autoDeleteEnabled: body.auto_delete_enabled ?? true
        })
        .returning();
      result = created;
    }

    return { settings: result };
  });

  // Manual trigger audit cleanup (admin only)
  app.post('/audit-settings:cleanup', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    if (!actorIsAdminOrOwner(actor)) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only admins/owners can trigger audit cleanup' });
    }

    const { tickAuditCleanup } = await import('../scheduler/audit_cleanup.js');
    const { deleted } = await tickAuditCleanup({
      db: app.db,
      workspaceId: actor.workspaceId
    });

    return { success: true, deleted };
  });

  // --- Emergency Switch (Global Agent Disable) ---
  app.get('/system/emergency-switch', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    if (!actorIsAdminOrOwner(actor)) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only admins/owners can view emergency switch status' });
    }

    const { getAgentWriteStatus } = await import('../domain/emergency_switch.js');
    const status = getAgentWriteStatus();

    return {
      agent_writes_disabled: status.disabled,
      source: status.source,
      environment_variable: process.env.TASK_OS_DISABLE_AGENT_WRITES ?? 'not set'
    };
  });

  app.post('/system/emergency-switch', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    if (!actorIsAdminOrOwner(actor)) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only admins/owners can control emergency switch' });
    }

    const body = z
      .object({
        disable_agent_writes: z.boolean()
      })
      .parse(req.body ?? {});

    // Check if environment variable is set (it takes priority)
    if (process.env.TASK_OS_DISABLE_AGENT_WRITES === 'true') {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Emergency switch is controlled by environment variable TASK_OS_DISABLE_AGENT_WRITES=true. Cannot override via API.'
      });
    }

    const { setAgentWriteDisabled, getAgentWriteStatus } = await import('../domain/emergency_switch.js');
    setAgentWriteDisabled(body.disable_agent_writes);

    req.log.info(
      {
        actor_type: actor.actorType,
        actor_id: actor.actorId,
        workspace_id: actor.workspaceId,
        disabled: body.disable_agent_writes
      },
      'emergency_switch.changed'
    );

    const status = getAgentWriteStatus();
    return {
      success: true,
      agent_writes_disabled: status.disabled,
      source: status.source
    };
  });

  app.get('/timeblocks', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        from: z.string().datetime(),
        to: z.string().datetime(),
        limit: z.coerce.number().int().min(1).max(2000).optional().default(500)
      })
      .parse(req.query);

    const from = new Date(q.from);
    const to = new Date(q.to);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to.getTime() <= from.getTime()) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid from/to range' });
    }

    const whereParts: any[] = [
      eq(timeBlocks.workspaceId, actor.workspaceId),
      lt(timeBlocks.startAt, to),
      gt(timeBlocks.endAt, from)
    ];

    // If a timeblock references a task in a restricted list, hide it from non-admin human/integration actors.
    if ((actor.actorType === 'human' || actor.actorType === 'integration') && !actorIsAdminOrOwner(actor)) {
      whereParts.push(
        sql`(
          ${timeBlocks.taskId} is null
          or exists (
            select 1
            from tasks t
            left join lists l on l.id = t.list_id and l.workspace_id = t.workspace_id
            left join list_members lm on lm.list_id = t.list_id and lm.workspace_id = t.workspace_id and lm.user_id = ${actor.actorId}
            where t.workspace_id = ${actor.workspaceId}
              and t.id = ${timeBlocks.taskId}
              and (
                t.list_id is null
                or l.access = 'workspace'
                or lm.user_id is not null
              )
          )
        )`
      );
    }

    const rows = await app.db
      .select()
      .from(timeBlocks)
      .where(and(...whereParts))
      .orderBy(timeBlocks.startAt)
      .limit(q.limit);

    return { time_blocks: rows };
  });

  app.get('/reminders', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        status: z.enum(['scheduled', 'sent', 'acked', 'canceled', 'dead']).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional().default(50)
      })
      .parse(req.query);

    const whereParts: any[] = [eq(reminders.workspaceId, actor.workspaceId)];
    if (q.status) whereParts.push(eq(reminders.status, q.status));

    const rows = await app.db
      .select()
      .from(reminders)
      .where(and(...whereParts))
      .orderBy(desc(reminders.createdAt))
      .limit(q.limit);

    return { reminders: rows };
  });

  app.post('/reminders/tick', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    // MVP safety: don't let agents/integrations trigger the scheduler loop.
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can tick reminders (MVP)' });
    }

    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(200).optional().default(50)
      })
      .parse(req.query);
    const t = await tickRemindersForWorkspace({ db: app.db, actor, limit: q.limit });

    const provider = createPushProviderFromEnv();
    const push = t.createdNotificationIds.length
      ? await dispatchPushForNotifications({
          db: app.db,
          actor,
          provider,
          notificationIds: t.createdNotificationIds
        })
      : { attempted: 0, sent: 0, failed: 0 };

    return {
      processed: t.processed,
      created_notifications: t.createdNotificationIds.length,
      suppressed: t.suppressed,
      push
    };
  });

  app.get('/search', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        q: z.string().min(1),
        limit: z.coerce.number().int().min(1).max(100).optional().default(20)
      })
      .parse(req.query);

    const term = `%${q.q}%`;
    const taskTerm = or(ilike(tasks.title, term), ilike(tasks.description, term))!;

    const taskRows = await app.db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.workspaceId, actor.workspaceId),
          isNull(tasks.deletedAt),
          taskTerm,
          (actor.actorType === 'human' || actor.actorType === 'integration') && !actorIsAdminOrOwner(actor)
            ? sql`(
                ${tasks.listId} is null
                or exists (
                  select 1 from lists l
                  where l.workspace_id = ${actor.workspaceId}
                    and l.id = ${tasks.listId}
                    and l.access = 'workspace'
                )
                or exists (
                  select 1 from list_members lm
                  where lm.workspace_id = ${actor.workspaceId}
                    and lm.list_id = ${tasks.listId}
                    and lm.user_id = ${actor.actorId}
                )
              )`
            : sql`true`
        )
      )
      .orderBy(desc(tasks.updatedAt))
      .limit(q.limit);

    const listRows = await app.db
      .select()
      .from(lists)
      .where(
        and(
          eq(lists.workspaceId, actor.workspaceId),
          ilike(lists.name, term),
          (actor.actorType === 'human' || actor.actorType === 'integration') && !actorIsAdminOrOwner(actor)
            ? or(
                eq(lists.access, 'workspace'),
                sql`exists (
                  select 1 from list_members lm
                  where lm.workspace_id = ${actor.workspaceId}
                    and lm.list_id = ${lists.id}
                    and lm.user_id = ${actor.actorId}
                )`
              )
            : sql`true`
        )
      )
      .orderBy(desc(lists.updatedAt))
      .limit(q.limit);

    const approvalRows = await app.db
      .select({ approval: approvals, changeset: changesets })
      .from(approvals)
      .innerJoin(
        changesets,
        and(eq(changesets.id, approvals.changesetId), eq(changesets.workspaceId, actor.workspaceId))
      )
      .where(
        and(
          eq(approvals.workspaceId, actor.workspaceId),
          or(
            ilike(approvals.reason, term),
            ilike(sql`${approvals.id}::text`, term),
            ilike(sql`${approvals.changesetId}::text`, term),
            ilike(changesets.idempotencyKey, term),
            ilike(sql`${changesets.operations}::text`, term),
            ilike(sql`${changesets.computedDiff}::text`, term)
          )
        )
      )
      .orderBy(desc(approvals.createdAt))
      .limit(q.limit);

    const agentRunRows = await app.db
      .select()
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.workspaceId, actor.workspaceId),
          or(
            ilike(agentRuns.inputSummary, term),
            ilike(sql`${agentRuns.id}::text`, term),
            ilike(sql`${agentRuns.status}::text`, term),
            ilike(sql`${agentRuns.plan}::text`, term),
            ilike(sql`${agentRuns.toolCalls}::text`, term),
            ilike(sql`${agentRuns.artifacts}::text`, term)
          )
        )
      )
      .orderBy(desc(agentRuns.startedAt))
      .limit(q.limit);

    return { tasks: taskRows, lists: listRows, approvals: approvalRows, agent_runs: agentRunRows };
  });

  // Vector similarity search for tasks
  app.get('/search/similar', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        q: z.string().min(1),
        resource_type: z.enum(['task', 'list', 'comment']).optional().default('task'),
        limit: z.coerce.number().int().min(1).max(100).optional().default(20),
        threshold: z.coerce.number().min(0).max(1).optional().default(0.5)
      })
      .parse(req.query);

    // Generate embedding for query
    const queryVector = fakeEmbed(q.q, DEFAULT_EMBED_DIMS);

    // Fetch all embeddings for this resource type in workspace
    const embedRows = await app.db
      .select()
      .from(embeddings)
      .where(
        and(
          eq(embeddings.workspaceId, actor.workspaceId),
          eq(embeddings.resourceType, q.resource_type),
          eq(embeddings.model, DEFAULT_EMBED_MODEL)
        )
      )
      .limit(1000);

    if (!embedRows.length) {
      return { results: [], query_vector_dims: queryVector.length };
    }

    // Compute similarities and filter by threshold
    const scored = embedRows
      .map((row: any) => {
        const rowVector = row.vector as number[];
        const score = cosineSimilarity(queryVector, rowVector);
        return { resourceId: row.resourceId, score, embedding: row };
      })
      .filter((r) => r.score >= q.threshold)
      .sort((a, b) => b.score - a.score)
      .slice(0, q.limit);

    if (!scored.length) {
      return { results: [], query_vector_dims: queryVector.length };
    }

    // Fetch the actual resources
    const resourceIds = scored.map((s) => s.resourceId);
    const scoreByResourceId = new Map(scored.map((s) => [s.resourceId, s.score]));

    let results: any[] = [];

    if (q.resource_type === 'task') {
      const taskRows = await app.db
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.workspaceId, actor.workspaceId),
            isNull(tasks.deletedAt),
            inArray(tasks.id, resourceIds),
            // Apply list access filter for non-admin users
            (actor.actorType === 'human' || actor.actorType === 'integration') && !actorIsAdminOrOwner(actor)
              ? sql`(
                  ${tasks.listId} is null
                  or exists (
                    select 1 from lists l
                    where l.workspace_id = ${actor.workspaceId}
                      and l.id = ${tasks.listId}
                      and l.access = 'workspace'
                  )
                  or exists (
                    select 1 from list_members lm
                    where lm.workspace_id = ${actor.workspaceId}
                      and lm.list_id = ${tasks.listId}
                      and lm.user_id = ${actor.actorId}
                  )
                )`
              : sql`true`
          )
        );

      results = taskRows.map((t: any) => ({
        task: t,
        score: scoreByResourceId.get(t.id) ?? 0,
        resource_type: 'task'
      }));
    } else if (q.resource_type === 'list') {
      const listRows = await app.db
        .select()
        .from(lists)
        .where(
          and(
            eq(lists.workspaceId, actor.workspaceId),
            inArray(lists.id, resourceIds)
          )
        );

      results = listRows.map((l: any) => ({
        list: l,
        score: scoreByResourceId.get(l.id) ?? 0,
        resource_type: 'list'
      }));
    }

    // Sort by score descending
    results.sort((a, b) => b.score - a.score);

    return {
      results,
      query_vector_dims: queryVector.length,
      total_candidates: embedRows.length,
      threshold: q.threshold
    };
  });

  app.get('/tasks/:id', async (req, reply) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    const task = await requireTaskAccess(app.db, actor, p.id, 'read');
    reply.header('etag', taskEtag(task));
    return { task };
  });

  app.get('/tasks/:id/watchers', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    await requireTaskAccess(app.db, actor, p.id, 'read');

    const rows = await app.db
      .select({ user: users, createdAt: taskWatchers.createdAt })
      .from(taskWatchers)
      .innerJoin(users, eq(users.id, taskWatchers.userId))
      .where(and(eq(taskWatchers.workspaceId, actor.workspaceId), eq(taskWatchers.taskId, p.id)))
      .orderBy(users.email)
      .limit(500);

    return { watchers: rows.map((r: any) => ({ user: r.user, createdAt: r.createdAt })) };
  });

  app.get('/tasks/:id/comments', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    await requireTaskAccess(app.db, actor, p.id, 'read');

    const q = z
      .object({
        include_deleted: z.coerce.boolean().optional().default(false),
        limit: z.coerce.number().int().min(1).max(200).optional().default(50)
      })
      .parse(req.query);

    const whereParts: any[] = [
      eq(taskComments.workspaceId, actor.workspaceId),
      eq(taskComments.taskId, p.id)
    ];
    if (!q.include_deleted || !actorIsAdminOrOwner(actor)) whereParts.push(isNull(taskComments.deletedAt));

    const rows = await app.db
      .select()
      .from(taskComments)
      .where(and(...whereParts))
      .orderBy(desc(taskComments.createdAt))
      .limit(q.limit);

    return { comments: rows };
  });

  app.get('/tasks/:id/dependencies', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    await requireTaskAccess(app.db, actor, p.id, 'read');

    const blockedBy = await app.db
      .select({ blockerTaskId: taskDependencies.blockerTaskId })
      .from(taskDependencies)
      .where(and(eq(taskDependencies.workspaceId, actor.workspaceId), eq(taskDependencies.blockedTaskId, p.id)));

    const blocks = await app.db
      .select({ blockedTaskId: taskDependencies.blockedTaskId })
      .from(taskDependencies)
      .where(and(eq(taskDependencies.workspaceId, actor.workspaceId), eq(taskDependencies.blockerTaskId, p.id)));

    const blockerIds = Array.from(new Set((blockedBy ?? []).map((r: any) => r.blockerTaskId).filter(Boolean)));
    const blockedIds = Array.from(new Set((blocks ?? []).map((r: any) => r.blockedTaskId).filter(Boolean)));

    const blockers = blockerIds.length
      ? await app.db
          .select({ id: tasks.id, title: tasks.title, status: tasks.status, deletedAt: tasks.deletedAt })
          .from(tasks)
          .where(and(eq(tasks.workspaceId, actor.workspaceId), inArray(tasks.id, blockerIds)))
      : [];

    const blocked = blockedIds.length
      ? await app.db
          .select({ id: tasks.id, title: tasks.title, status: tasks.status, deletedAt: tasks.deletedAt })
          .from(tasks)
          .where(and(eq(tasks.workspaceId, actor.workspaceId), inArray(tasks.id, blockedIds)))
      : [];

    const isBlocked = blockers.some((b: any) => !b.deletedAt && b.status !== 'done' && b.status !== 'canceled');

    return { blocked_by: blockers, blocks: blocked, is_blocked: isBlocked };
  });

  // --- ChangeSet pipeline ---
  app.post('/changesets:propose', async (req, reply) => {
    const actor = await requireActor(app.db, req);

    const body = ProposeBody.parse(req.body);
    req.log.info(
      {
        actor_type: actor.actorType,
        actor_id: actor.actorId,
        workspace_id: actor.workspaceId,
        agent_run_id: body.agent_run_id ?? null,
        idempotency_key: body.idempotency_key,
        dry_run: body.dry_run
      },
      'changeset.propose'
    );

    // idempotency: return existing changeset if already proposed.
    const existing = await app.db
      .select()
      .from(changesets)
      .where(
        and(
          eq(changesets.workspaceId, actor.workspaceId),
          eq(changesets.actorType, actor.actorType),
          eq(changesets.actorId, actor.actorId),
          eq(changesets.idempotencyKey, body.idempotency_key)
        )
      )
      .limit(1);

    if (existing[0]) {
      return { changeset: existing[0] };
    }

    await authorizeOperationsForActor(app.db, actor, body.operations);

    const computedDiff = await computeDiff({
      db: app.db,
      workspaceId: actor.workspaceId,
      operations: body.operations
    });

    const policy = decidePolicy({ actorType: actor.actorType, actorId: actor.actorId, actorScopes: actor.scopes, actorRole: (actor as any).role ?? null, operations: body.operations });

    if (policy.decision === 'DENY') {
      throw new ApiError({
        code: 'POLICY_DENIED',
        statusCode: 403,
        message: policy.reason,
        details: { policy }
      });
    }

    if (body.dry_run) {
      return {
        changeset: {
          id: 'dry_run',
          workspaceId: actor.workspaceId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentRunId: body.agent_run_id ?? null,
          idempotencyKey: body.idempotency_key,
          operations: body.operations,
          computedDiff,
          riskScore: policy.riskScore,
          policyDecision: policy.decision,
          policyReason: policy.reason,
          status: policy.decision === 'REQUIRE_APPROVAL' ? 'requires_approval' : 'proposed',
          appliedAt: null,
          createdAt: nowIso(),
          updatedAt: nowIso()
        }
      };
    }

    const created = await app.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(changesets)
        .values({
          workspaceId: actor.workspaceId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentRunId: body.agent_run_id ?? null,
          idempotencyKey: body.idempotency_key,
          operations: body.operations,
          computedDiff,
          riskScore: policy.riskScore,
          policyDecision: policy.decision,
          policyReason: policy.reason,
          status: policy.decision === 'REQUIRE_APPROVAL' ? 'requires_approval' : 'proposed'
        })
        .returning();

      if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create changeset' });

      if (policy.decision === 'REQUIRE_APPROVAL') {
        const appr = await createApprovalRowForChangeset({ tx, workspaceId: actor.workspaceId, changesetId: row.id, actor });

        await tx.insert(outboxEvents).values({
          workspaceId: actor.workspaceId,
          eventType: 'approval.created',
          aggregateType: 'approval',
          aggregateId: appr.id,
          payload: {
            approval_id: appr.id,
            changeset_id: row.id,
            actor
          }
        });

        const settings = await loadWorkspaceNotificationSettingsRow(tx, actor.workspaceId);
        if ((settings as any).approvalsEnabled) {
          const notif = await upsertNotificationByDedupeKey({
            tx,
            workspaceId: actor.workspaceId,
            type: 'approval',
            resourceType: 'approval',
            resourceId: appr.id,
            dedupeKey: `approval.created:${appr.id}`,
            payload: { approval_id: appr.id, changeset_id: row.id }
          });
          if (notif) await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
        }
      }

      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: 'changeset.proposed',
        aggregateType: 'changeset',
        aggregateId: row.id,
        payload: {
          changeset: row,
          actor
        }
      });

      return row;
    });

    req.log.info(
      {
        changeset_id: created.id,
        policy_decision: created.policyDecision,
        status: created.status,
        risk_score: created.riskScore
      },
      'changeset.proposed'
    );

    reply.status(201);
    return { changeset: created };
  });

  app.post('/changesets/:id/apply', async (req) => {
    const actor = await requireActor(app.db, req);
    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    ApplyBody.parse(req.body ?? {});

    req.log.info(
      { actor_type: actor.actorType, actor_id: actor.actorId, workspace_id: actor.workspaceId, changeset_id: p.id },
      'changeset.apply'
    );

    requireScope(actor, 'write');
    const out = await applyChangesetCore({ db: app.db, actor, requestId: req.id, changesetId: p.id });
    const applied = out.changeset;

    req.log.info({ changeset_id: applied.id, status: applied.status }, 'changeset.applied');
    return { changeset: applied, applied: true };
  });

  // --- Approvals ---
  app.get('/approvals', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        decision: z.enum(['pending', 'approved', 'rejected']).optional(),
        actor_type: z.enum(['human', 'agent', 'integration', 'system']).optional(),
        actor_id: z.string().uuid().optional(),
        risk_score_min: z.coerce.number().int().min(0).max(100).optional(),
        risk_score_max: z.coerce.number().int().min(0).max(100).optional(),
        sla_breached: z.coerce.boolean().optional(),
        escalated: z.coerce.boolean().optional(),
        created_from: z.string().datetime().optional(),
        created_to: z.string().datetime().optional(),
        limit: z.coerce.number().int().min(1).max(5000).optional().default(50),
        offset: z.coerce.number().int().min(0).optional().default(0)
      })
      .parse(req.query);

    const whereParts: any[] = [eq(approvals.workspaceId, actor.workspaceId)];
    if (q.decision) whereParts.push(eq(approvals.decision, q.decision));
    if (q.sla_breached !== undefined) whereParts.push(eq(approvals.slaBreached, q.sla_breached));
    if (q.escalated !== undefined) {
      whereParts.push(q.escalated ? isNotNull(approvals.escalatedAt) : isNull(approvals.escalatedAt));
    }
    if (q.created_from) whereParts.push(gte(approvals.createdAt, new Date(q.created_from)));
    if (q.created_to) whereParts.push(lte(approvals.createdAt, new Date(q.created_to)));

    // Filter by changeset fields
    if (q.actor_type) whereParts.push(eq(changesets.actorType, q.actor_type));
    if (q.actor_id) whereParts.push(eq(changesets.actorId, q.actor_id));
    if (q.risk_score_min !== undefined) whereParts.push(gte(changesets.riskScore, q.risk_score_min));
    if (q.risk_score_max !== undefined) whereParts.push(lte(changesets.riskScore, q.risk_score_max));

    if ((actor.actorType === 'human' || actor.actorType === 'integration') && !actorIsAdminOrOwner(actor)) {
      whereParts.push(eq(changesets.actorType, actor.actorType));
      whereParts.push(eq(changesets.actorId, actor.actorId));
    }

    const rows = await app.db
      .select({ approval: approvals, changeset: changesets })
      .from(approvals)
      .innerJoin(changesets, eq(approvals.changesetId, changesets.id))
      .where(and(...whereParts))
      .orderBy(desc(approvals.createdAt))
      .limit(q.limit)
      .offset(q.offset);

    // Get total count
    const [countRow] = await app.db
      .select({ count: sql<number>`count(*)` })
      .from(approvals)
      .innerJoin(changesets, eq(approvals.changesetId, changesets.id))
      .where(and(...whereParts));

    return {
      approvals: rows,
      total: Number(countRow?.count ?? 0),
      limit: q.limit,
      offset: q.offset
    };
  });

  // Batch approve/reject multiple approvals
  app.post('/approvals/batch', async (req) => {
    const actor = await requireActor(app.db, req);
    if (!actor.scopes.includes('approve')) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Missing scope: approve' });
    }

    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can approve/reject' });
    }

    const body = z
      .object({
        approval_ids: z.array(z.string().uuid()).min(1).max(50),
        action: z.enum(['approve', 'reject']),
        reason: z.string().optional()
      })
      .parse(req.body ?? {});

    req.log.info(
      {
        actor_type: actor.actorType,
        actor_id: actor.actorId,
        workspace_id: actor.workspaceId,
        approval_ids: body.approval_ids,
        action: body.action
      },
      'approval.batch'
    );

    const settings: any = await loadWorkspaceApprovalSettingsRow(app.db, actor.workspaceId);
    const approverRoles = Array.isArray(settings?.approverRoles) ? settings.approverRoles : [];
    const approverUserIds = Array.isArray(settings?.approverUserIds) ? settings.approverUserIds : [];
    const allowByRole = approverRoles.includes((actor as any).role);
    const allowByUser = approverUserIds.includes(actor.actorId);
    if (!allowByRole && !allowByUser) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Not an eligible approver' });
    }

    const results: Array<{
      approval_id: string;
      success: boolean;
      error?: string;
      approval?: any;
    }> = [];

    for (const approvalId of body.approval_ids) {
      try {
        const result = await app.db.transaction(async (tx) => {
          const [appr] = await tx
            .select()
            .from(approvals)
            .where(and(eq(approvals.workspaceId, actor.workspaceId), eq(approvals.id, approvalId)))
            .limit(1);

          if (!appr) {
            throw new Error('Approval not found');
          }

          if (appr.decision !== 'pending') {
            // Already processed, skip silently
            return { approval: appr, skipped: true };
          }

          const now = new Date();
          if ((appr as any).expiresAt && new Date((appr as any).expiresAt).getTime() <= now.getTime()) {
            throw new Error('Approval expired');
          }

          const [cs] = await tx
            .select({ actorType: changesets.actorType, actorId: changesets.actorId })
            .from(changesets)
            .where(and(eq(changesets.workspaceId, actor.workspaceId), eq(changesets.id, appr.changesetId)))
            .limit(1);

          if (cs && cs.actorType === 'human' && String(cs.actorId) === actor.actorId && !settings?.allowSelfApprove) {
            throw new Error('Self-approval is disabled');
          }

          const decision = body.action === 'approve' ? 'approved' : 'rejected';
          const [row] = await tx
            .update(approvals)
            .set({ decision, decidedAt: now, decidedByUserId: actor.actorId, reason: body.reason ?? undefined })
            .where(eq(approvals.id, appr.id))
            .returning();

          await tx
            .update(changesets)
            .set({ status: decision, updatedAt: now })
            .where(eq(changesets.id, appr.changesetId));

          const eventType = body.action === 'approve' ? 'approval.approved' : 'approval.rejected';
          await tx.insert(outboxEvents).values({
            workspaceId: actor.workspaceId,
            eventType,
            aggregateType: 'approval',
            aggregateId: appr.id,
            payload: { approval_id: appr.id, changeset_id: appr.changesetId, actor, reason: body.reason }
          });

          const notifSettings = await loadWorkspaceNotificationSettingsRow(tx, actor.workspaceId);
          if ((notifSettings as any).approvalsEnabled) {
            const [targetChangeset] = await tx
              .select({ actorType: changesets.actorType, actorId: changesets.actorId })
              .from(changesets)
              .where(and(eq(changesets.workspaceId, actor.workspaceId), eq(changesets.id, appr.changesetId)))
              .limit(1);
            const decisionUserId = targetChangeset?.actorType === 'human' ? targetChangeset.actorId : null;
            if (decisionUserId) {
              const notif = await upsertNotificationByDedupeKey({
                tx,
                workspaceId: actor.workspaceId,
                userId: decisionUserId,
                type: 'approval_decision',
                resourceType: 'approval',
                resourceId: appr.id,
                dedupeKey: `approval.${decision}:${appr.id}`,
                payload: { approval_id: appr.id, changeset_id: appr.changesetId, decision, reason: body.reason }
              });
              if (notif) await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
            }
          }

          return { approval: row, skipped: false };
        });

        results.push({
          approval_id: approvalId,
          success: true,
          approval: result.skipped ? result.approval : result.approval
        });
      } catch (err: any) {
        results.push({
          approval_id: approvalId,
          success: false,
          error: err?.message ?? 'Unknown error'
        });
      }
    }

    const succeeded = results.filter((r) => r.success).length;
    const failed = results.filter((r) => !r.success).length;

    return {
      results,
      summary: {
        total: body.approval_ids.length,
        succeeded,
        failed
      }
    };
  });

  app.post('/approvals/:id/approve', async (req) => {
    const actor = await requireActor(app.db, req);
    if (!actor.scopes.includes('approve')) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Missing scope: approve' });
    }

    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can approve' });
    }

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = ApproveRejectBody.parse(req.body ?? {});

    req.log.info(
      { actor_type: actor.actorType, actor_id: actor.actorId, workspace_id: actor.workspaceId, approval_id: p.id },
      'approval.approve'
    );

    const updated = await app.db.transaction(async (tx) => {
      const [appr] = await tx
        .select()
        .from(approvals)
        .where(and(eq(approvals.workspaceId, actor.workspaceId), eq(approvals.id, p.id)))
        .limit(1);
      if (!appr) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Approval not found' });
      if (appr.decision !== 'pending') return appr;

      const now = new Date();
      if ((appr as any).expiresAt && new Date((appr as any).expiresAt).getTime() <= now.getTime()) {
        throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Approval expired' });
      }

      const settings: any = await loadWorkspaceApprovalSettingsRow(tx, actor.workspaceId);
      const approverRoles = Array.isArray(settings?.approverRoles) ? settings.approverRoles : [];
      const approverUserIds = Array.isArray(settings?.approverUserIds) ? settings.approverUserIds : [];
      const allowByRole = approverRoles.includes((actor as any).role);
      const allowByUser = approverUserIds.includes(actor.actorId);
      if (!allowByRole && !allowByUser) {
        throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Not an eligible approver' });
      }

      const [cs] = await tx
        .select({ actorType: changesets.actorType, actorId: changesets.actorId })
        .from(changesets)
        .where(and(eq(changesets.workspaceId, actor.workspaceId), eq(changesets.id, appr.changesetId)))
        .limit(1);
      if (cs && cs.actorType === 'human' && String(cs.actorId) === actor.actorId && !settings?.allowSelfApprove) {
        throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Self-approval is disabled' });
      }

      const [row] = await tx
        .update(approvals)
        .set({ decision: 'approved', decidedAt: now, decidedByUserId: actor.actorId, reason: body.reason })
        .where(eq(approvals.id, appr.id))
        .returning();

      await tx
        .update(changesets)
        .set({ status: 'approved', updatedAt: now })
        .where(eq(changesets.id, appr.changesetId));

      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: 'approval.approved',
        aggregateType: 'approval',
        aggregateId: appr.id,
        payload: { approval_id: appr.id, changeset_id: appr.changesetId, actor, reason: body.reason }
      });

      const notifSettings = await loadWorkspaceNotificationSettingsRow(tx, actor.workspaceId);
      if ((notifSettings as any).approvalsEnabled) {
        const [targetChangeset] = await tx
          .select({ actorType: changesets.actorType, actorId: changesets.actorId })
          .from(changesets)
          .where(and(eq(changesets.workspaceId, actor.workspaceId), eq(changesets.id, appr.changesetId)))
          .limit(1);
        const decisionUserId = targetChangeset?.actorType === 'human' ? targetChangeset.actorId : null;
        if (decisionUserId) {
          const notif = await upsertNotificationByDedupeKey({
            tx,
            workspaceId: actor.workspaceId,
            userId: decisionUserId,
            type: 'approval_decision',
            resourceType: 'approval',
            resourceId: appr.id,
            dedupeKey: `approval.approved:${appr.id}`,
            payload: { approval_id: appr.id, changeset_id: appr.changesetId, decision: 'approved', reason: body.reason }
          });
          if (notif) await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
        }
      }

      return row ?? appr;
    });

    const [approvedRow] = await app.db
      .select()
      .from(approvals)
      .where(and(eq(approvals.workspaceId, actor.workspaceId), eq(approvals.id, p.id)))
      .limit(1);

    if (approvedRow?.changesetId) {
      await applyChangesetCore({ db: app.db, actor, requestId: req.id, changesetId: approvedRow.changesetId });
    }

    return { approval: approvedRow ?? updated };
  });

  app.post('/approvals/:id/reject', async (req) => {
    const actor = await requireActor(app.db, req);
    if (!actor.scopes.includes('approve')) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Missing scope: approve' });
    }

    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can reject' });
    }

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = ApproveRejectBody.parse(req.body ?? {});

    req.log.info(
      { actor_type: actor.actorType, actor_id: actor.actorId, workspace_id: actor.workspaceId, approval_id: p.id },
      'approval.reject'
    );

    const updated = await app.db.transaction(async (tx) => {
      const [appr] = await tx
        .select()
        .from(approvals)
        .where(and(eq(approvals.workspaceId, actor.workspaceId), eq(approvals.id, p.id)))
        .limit(1);
      if (!appr) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Approval not found' });
      if (appr.decision !== 'pending') return appr;

      const now = new Date();
      if ((appr as any).expiresAt && new Date((appr as any).expiresAt).getTime() <= now.getTime()) {
        throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Approval expired' });
      }

      const settings: any = await loadWorkspaceApprovalSettingsRow(tx, actor.workspaceId);
      const approverRoles = Array.isArray(settings?.approverRoles) ? settings.approverRoles : [];
      const approverUserIds = Array.isArray(settings?.approverUserIds) ? settings.approverUserIds : [];
      const allowByRole = approverRoles.includes((actor as any).role);
      const allowByUser = approverUserIds.includes(actor.actorId);
      if (!allowByRole && !allowByUser) {
        throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Not an eligible approver' });
      }

      const [cs] = await tx
        .select({ actorType: changesets.actorType, actorId: changesets.actorId })
        .from(changesets)
        .where(and(eq(changesets.workspaceId, actor.workspaceId), eq(changesets.id, appr.changesetId)))
        .limit(1);
      if (cs && cs.actorType === 'human' && String(cs.actorId) === actor.actorId && !settings?.allowSelfApprove) {
        throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Self-approval is disabled' });
      }

      const [row] = await tx
        .update(approvals)
        .set({ decision: 'rejected', decidedAt: now, decidedByUserId: actor.actorId, reason: body.reason })
        .where(eq(approvals.id, appr.id))
        .returning();

      await tx
        .update(changesets)
        .set({ status: 'rejected', updatedAt: now })
        .where(eq(changesets.id, appr.changesetId));

      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: 'approval.rejected',
        aggregateType: 'approval',
        aggregateId: appr.id,
        payload: { approval_id: appr.id, changeset_id: appr.changesetId, actor, reason: body.reason }
      });

      const notifSettings2 = await loadWorkspaceNotificationSettingsRow(tx, actor.workspaceId);
      if ((notifSettings2 as any).approvalsEnabled) {
        const [targetChangeset] = await tx
          .select({ actorType: changesets.actorType, actorId: changesets.actorId })
          .from(changesets)
          .where(and(eq(changesets.workspaceId, actor.workspaceId), eq(changesets.id, appr.changesetId)))
          .limit(1);
        const decisionUserId = targetChangeset?.actorType === 'human' ? targetChangeset.actorId : null;
        if (decisionUserId) {
          const notif = await upsertNotificationByDedupeKey({
            tx,
            workspaceId: actor.workspaceId,
            userId: decisionUserId,
            type: 'approval_decision',
            resourceType: 'approval',
            resourceId: appr.id,
            dedupeKey: `approval.rejected:${appr.id}`,
            payload: { approval_id: appr.id, changeset_id: appr.changesetId, decision: 'rejected', reason: body.reason }
          });
          if (notif) await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
        }
      }

      return row ?? appr;
    });

    return { approval: updated };
  });

  // --- AI Agents Management ---
  app.get('/agents', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        status: z.enum(['active', 'paused', 'archived']).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional().default(50)
      })
      .parse(req.query);

    const whereParts = [eq(agents.workspaceId, actor.workspaceId)];
    if (q.status) whereParts.push(eq(agents.status, q.status));
    else whereParts.push(eq(agents.status, 'active')); // Default to active

    const rows = await app.db
      .select()
      .from(agents)
      .where(and(...whereParts))
      .orderBy(desc(agents.createdAt))
      .limit(q.limit);

    return { agents: rows };
  });

  app.get('/agents/:id', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    const [row] = await app.db
      .select()
      .from(agents)
      .where(and(eq(agents.workspaceId, actor.workspaceId), eq(agents.id, p.id)))
      .limit(1);

    if (!row) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Agent not found' });
    return { agent: row };
  });

  app.post('/agents', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');
    requireWorkspaceRoleAtLeast(actor, 'boss');

    const body = z
      .object({
        name: z.string().min(1).max(100),
        description: z.string().max(500).optional(),
        capabilities: z.array(z.string()).optional(),
        config: AgentConfigInputSchema.optional()
      })
      .parse(req.body);

    const [row] = await app.db
      .insert(agents)
      .values({
        workspaceId: actor.workspaceId,
        name: body.name,
        description: body.description ?? '',
        capabilities: body.capabilities ?? [],
        config: body.config ?? {},
        status: 'active',
        createdBy: actor.actorId
      })
      .returning();

    // Create auth token for the agent
    const token = `agent_${randomUUID().replace(/-/g, '')}`;
    const tokenHash = sha256Hex(token);
    await app.db.insert(authTokens).values({
      workspaceId: actor.workspaceId,
      actorType: 'agent',
      actorId: row.id,
      tokenHash,
      scopes: ['read', 'write']
    });

    return { agent: row, api_key: token };
  });

  app.patch('/agents/:id', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');
    requireWorkspaceRoleAtLeast(actor, 'boss');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z
      .object({
        name: z.string().min(1).max(100).optional(),
        description: z.string().max(500).optional(),
        capabilities: z.array(z.string()).optional(),
        config: AgentConfigInputSchema.optional(),
        status: z.enum(['active', 'paused', 'archived']).optional()
      })
      .parse(req.body);

    const [row] = await app.db
      .update(agents)
      .set({
        ...(body.name !== undefined && { name: body.name }),
        ...(body.description !== undefined && { description: body.description }),
        ...(body.capabilities !== undefined && { capabilities: body.capabilities }),
        ...(body.config !== undefined && { config: body.config }),
        ...(body.status !== undefined && { status: body.status }),
        updatedAt: new Date(),
        version: sql`version + 1`
      })
      .where(and(eq(agents.workspaceId, actor.workspaceId), eq(agents.id, p.id)))
      .returning();

    if (!row) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Agent not found' });
    return { agent: row };
  });

  // --- Agent External API (for AI agents to interact) ---
  // These endpoints are designed for external AI services to call using their API keys

  // GET /agent/me - Get current agent identity (for agents to verify connection)
  app.get('/agent/me', async (req) => {
    const actor = await requireActor(app.db, req);
    // Only allow agent actors
    if (actor.actorType !== 'agent') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only agents can access this endpoint' });
    }

    const [agent] = await app.db
      .select()
      .from(agents)
      .where(and(eq(agents.workspaceId, actor.workspaceId), eq(agents.id, actor.actorId)))
      .limit(1);

    if (!agent) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Agent not found' });
    }

    return {
      agent: {
        id: agent.id,
        name: agent.name,
        description: agent.description,
        capabilities: agent.capabilities,
        status: agent.status,
        workspaceId: agent.workspaceId
      }
    };
  });

  // GET /agent/tasks - Get tasks assigned to this agent
  app.get('/agent/tasks', async (req) => {
    const actor = await requireActor(app.db, req);
    if (actor.actorType !== 'agent') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only agents can access this endpoint' });
    }

    const q = z
      .object({
        state: z.enum(['pending', 'in_progress', 'waiting_human', 'completed', 'failed', 'all']).optional().default('pending'),
        assignment_type: z.enum(['solo', 'collaborative', 'review', 'all']).optional().default('all'),
        limit: z.coerce.number().int().min(1).max(100).optional().default(50)
      })
      .parse(req.query);

    // Get assignments for this agent
    const whereParts = [
      eq(agentTaskAssignments.workspaceId, actor.workspaceId),
      eq(agentTaskAssignments.agentId, actor.actorId)
    ];

    if (q.state !== 'all') {
      whereParts.push(eq(agentTaskAssignments.state, q.state));
    }
    if (q.assignment_type !== 'all') {
      whereParts.push(eq(agentTaskAssignments.assignmentType, q.assignment_type));
    }

    const rows = await app.db
      .select({
        assignment: agentTaskAssignments,
        task: tasks
      })
      .from(agentTaskAssignments)
      .leftJoin(tasks, eq(agentTaskAssignments.taskId, tasks.id))
      .where(and(...whereParts))
      .orderBy(desc(agentTaskAssignments.updatedAt))
      .limit(q.limit);

    return {
      tasks: rows.map(r => ({
        assignmentId: r.assignment.id,
        assignmentType: r.assignment.assignmentType,
        state: r.assignment.state,
        agentNotes: r.assignment.agentNotes,
        humanFeedback: r.assignment.humanFeedback,
        assignedAt: r.assignment.createdAt,
        task: r.task
      }))
    };
  });

  // POST /agent/tasks/:taskId/accept - Accept a pending task
  app.post('/agent/tasks/:taskId/accept', async (req) => {
    const actor = await requireActor(app.db, req);
    if (actor.actorType !== 'agent') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only agents can access this endpoint' });
    }

    const p = z.object({ taskId: z.string().uuid() }).parse(req.params);

    // Find the assignment
    const [assignment] = await app.db
      .select()
      .from(agentTaskAssignments)
      .where(and(
        eq(agentTaskAssignments.workspaceId, actor.workspaceId),
        eq(agentTaskAssignments.agentId, actor.actorId),
        eq(agentTaskAssignments.taskId, p.taskId)
      ))
      .limit(1);

    if (!assignment) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Assignment not found' });
    }

    if (assignment.state !== 'pending') {
      throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Task is not in pending state' });
    }

    await app.db
      .update(agentTaskAssignments)
      .set({ state: 'in_progress', updatedAt: new Date() })
      .where(eq(agentTaskAssignments.id, assignment.id));

    return { success: true, state: 'in_progress' };
  });

  // POST /agent/tasks/:taskId/update - Update task progress and notes
  app.post('/agent/tasks/:taskId/update', async (req) => {
    const actor = await requireActor(app.db, req);
    if (actor.actorType !== 'agent') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only agents can access this endpoint' });
    }

    const p = z.object({ taskId: z.string().uuid() }).parse(req.params);
    const body = z.object({
      notes: z.string().max(5000).optional(),
      state: z.enum(['in_progress', 'waiting_human', 'completed', 'failed']).optional()
    }).parse(req.body);

    // Find the assignment
    const [assignment] = await app.db
      .select()
      .from(agentTaskAssignments)
      .where(and(
        eq(agentTaskAssignments.workspaceId, actor.workspaceId),
        eq(agentTaskAssignments.agentId, actor.actorId),
        eq(agentTaskAssignments.taskId, p.taskId)
      ))
      .limit(1);

    if (!assignment) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Assignment not found' });
    }

    const out = await app.db.transaction(async (tx) => {
      const now = new Date();

      const assignmentPatch: any = { updatedAt: now };
      if (body.notes !== undefined) assignmentPatch.agentNotes = body.notes;
      if (body.state !== undefined) assignmentPatch.state = body.state;

      const [updatedAssignment] = await tx
        .update(agentTaskAssignments)
        .set(assignmentPatch)
        .where(eq(agentTaskAssignments.id, assignment.id))
        .returning();

      let updatedTask: typeof tasks.$inferSelect | null = null;

      // Agent completion should close the task and trigger completion notifications.
      if (body.state === 'completed') {
        const [beforeTask] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.id, p.taskId)))
          .limit(1);

        if (beforeTask && !beforeTask.deletedAt && beforeTask.status !== 'done') {
          const [afterTask] = await tx
            .update(tasks)
            .set({ status: 'done', version: beforeTask.version + 1, updatedAt: now })
            .where(eq(tasks.id, beforeTask.id))
            .returning();

          if (afterTask) {
            updatedTask = afterTask;

            await tx.insert(auditEvents).values({
              workspaceId: actor.workspaceId,
              actorType: actor.actorType,
              actorId: actor.actorId,
              requestId: req.id,
              changesetId: null,
              agentRunId: null,
              eventType: 'task.updated',
              resourceType: 'task',
              resourceId: beforeTask.id,
              before: beforeTask,
              after: afterTask
            });

            await tx.insert(outboxEvents).values([
              {
                workspaceId: actor.workspaceId,
                eventType: 'task.updated',
                aggregateType: 'task',
                aggregateId: beforeTask.id,
                payload: {
                  task: afterTask,
                  actor,
                  source: 'agent.tasks.update',
                  assignment_id: assignment.id
                }
              },
              {
                workspaceId: actor.workspaceId,
                eventType: 'task.completed',
                aggregateType: 'task',
                aggregateId: beforeTask.id,
                payload: {
                  task_id: beforeTask.id,
                  task: afterTask,
                  notify_user_id: afterTask.notifyUserId ?? null,
                  actor,
                  source: 'agent.tasks.update',
                  assignment_id: assignment.id
                }
              }
            ]);

            if (afterTask.notifyUserId) {
              const notif = await upsertNotificationByDedupeKey({
                tx,
                workspaceId: actor.workspaceId,
                userId: afterTask.notifyUserId,
                type: 'task.completed',
                resourceType: 'task',
                resourceId: afterTask.id,
                dedupeKey: `task.completed:${afterTask.id}:v${afterTask.version}`,
                payload: {
                  task_id: afterTask.id,
                  status: afterTask.status,
                  notify_user_id: afterTask.notifyUserId,
                  source: 'agent.tasks.update'
                }
              });
              if (notif) {
                await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
              }
            }
          }
        }
      }

      // If a previously completed assignment later reports failure, reopen the task.
      if (body.state === 'failed') {
        const [beforeTask] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.id, p.taskId)))
          .limit(1);

        if (beforeTask && !beforeTask.deletedAt && beforeTask.status === 'done' && beforeTask.assigneeAgentId === actor.actorId) {
          const [afterTask] = await tx
            .update(tasks)
            .set({ status: 'doing', version: beforeTask.version + 1, updatedAt: now })
            .where(eq(tasks.id, beforeTask.id))
            .returning();

          if (afterTask) {
            await tx.insert(auditEvents).values({
              workspaceId: actor.workspaceId,
              actorType: actor.actorType,
              actorId: actor.actorId,
              requestId: req.id,
              changesetId: null,
              agentRunId: null,
              eventType: 'task.updated',
              resourceType: 'task',
              resourceId: beforeTask.id,
              before: beforeTask,
              after: afterTask
            });

            await tx.insert(outboxEvents).values({
              workspaceId: actor.workspaceId,
              eventType: 'task.updated',
              aggregateType: 'task',
              aggregateId: beforeTask.id,
              payload: {
                task: afterTask,
                actor,
                source: 'agent.tasks.update.failed_reopen',
                assignment_id: assignment.id
              }
            });

            if (afterTask.notifyUserId) {
              const notif = await upsertNotificationByDedupeKey({
                tx,
                workspaceId: actor.workspaceId,
                userId: afterTask.notifyUserId,
                type: 'agent_failure',
                resourceType: 'task',
                resourceId: afterTask.id,
                dedupeKey: `agent.failure:${afterTask.id}:v${afterTask.version}`,
                payload: {
                  task_id: afterTask.id,
                  status: afterTask.status,
                  notify_user_id: afterTask.notifyUserId,
                  source: 'agent.tasks.update.failed_reopen',
                  note: body.notes ?? null
                }
              });
              if (notif) {
                await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
              }
            }
          }
        }
      }

      return {
        state: body.state ?? updatedAssignment?.state ?? assignment.state,
        taskUpdated: Boolean(updatedTask),
        task: updatedTask
      };
    });

    return {
      success: true,
      state: out.state,
      task_updated: out.taskUpdated,
      task: out.task
        ? {
            id: out.task.id,
            status: out.task.status,
            version: out.task.version,
            notifyUserId: out.task.notifyUserId
          }
        : null
    };
  });

  // POST /agent/tasks/:taskId/feedback - Submit feedback for human review
  app.post('/agent/tasks/:taskId/feedback', async (req) => {
    const actor = await requireActor(app.db, req);
    if (actor.actorType !== 'agent') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only agents can access this endpoint' });
    }

    const p = z.object({ taskId: z.string().uuid() }).parse(req.params);
    const body = z.object({
      message: z.string().max(2000),
      requestChanges: z.boolean().optional()
    }).parse(req.body);

    const [assignment] = await app.db
      .select()
      .from(agentTaskAssignments)
      .where(and(
        eq(agentTaskAssignments.workspaceId, actor.workspaceId),
        eq(agentTaskAssignments.agentId, actor.actorId),
        eq(agentTaskAssignments.taskId, p.taskId)
      ))
      .limit(1);

    if (!assignment) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Assignment not found' });
    }

    await app.db
      .update(agentTaskAssignments)
      .set({
        agentNotes: body.message,
        state: body.requestChanges ? 'waiting_human' : assignment.state,
        updatedAt: new Date()
      })
      .where(eq(agentTaskAssignments.id, assignment.id));

    return { success: true };
  });

  // POST /agent/webhooks/test - Test webhook configuration
  app.post('/agent/webhooks/test', async (req) => {
    const actor = await requireActor(app.db, req);
    if (actor.actorType !== 'agent') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only agents can access this endpoint' });
    }

    await notifyTaskAssigned({
      db: app.db,
      agentId: actor.actorId,
      taskId: 'test-webhook',
      task: {
        title: 'Test Webhook',
        description: 'This is a test webhook from your agent',
        priority: 0,
        dueAt: null,
        status: 'todo'
      },
      assignmentType: 'solo'
    });

    return { success: true, message: 'Test webhook sent' };
  });

  // --- Agent Task Assignments (Human-AI Collaboration) ---
  app.get('/agent-assignments', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        agent_id: z.string().uuid().optional(),
        human_user_id: z.string().uuid().optional(),
        state: z.enum(['pending', 'in_progress', 'waiting_human', 'completed', 'failed']).optional(),
        assignment_type: z.enum(['solo', 'collaborative', 'review']).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional().default(50)
      })
      .parse(req.query);

    const whereParts = [eq(agentTaskAssignments.workspaceId, actor.workspaceId)];
    if (q.agent_id) whereParts.push(eq(agentTaskAssignments.agentId, q.agent_id));
    if (q.human_user_id) whereParts.push(eq(agentTaskAssignments.humanUserId, q.human_user_id));
    if (q.state) whereParts.push(eq(agentTaskAssignments.state, q.state));
    if (q.assignment_type) whereParts.push(eq(agentTaskAssignments.assignmentType, q.assignment_type));

    const rows = await app.db
      .select({
        assignment: agentTaskAssignments,
        agent: agents,
        task: tasks
      })
      .from(agentTaskAssignments)
      .leftJoin(agents, eq(agentTaskAssignments.agentId, agents.id))
      .leftJoin(tasks, eq(agentTaskAssignments.taskId, tasks.id))
      .where(and(...whereParts))
      .orderBy(desc(agentTaskAssignments.updatedAt))
      .limit(q.limit);

    return { assignments: rows };
  });

  app.post('/agent-assignments', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const body = z
      .object({
        agent_id: z.string().uuid(),
        task_id: z.string().uuid(),
        assignment_type: z.enum(['solo', 'collaborative', 'review']).default('solo'),
        human_user_id: z.string().uuid().optional()
      })
      .parse(req.body);

    // Verify the agent exists and is active
    const [agent] = await app.db
      .select()
      .from(agents)
      .where(and(
        eq(agents.workspaceId, actor.workspaceId),
        eq(agents.id, body.agent_id),
        eq(agents.status, 'active')
      ))
      .limit(1);

    if (!agent) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Agent not found or inactive' });

    // Also update the task's assignee to the agent
    const [updatedTask] = await app.db
      .update(tasks)
      .set({ assigneeUserId: null, assigneeAgentId: body.agent_id, updatedAt: new Date() })
      .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.id, body.task_id)))
      .returning();

    if (!updatedTask) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Task not found' });
    }

    const [row] = await app.db
      .insert(agentTaskAssignments)
      .values({
        workspaceId: actor.workspaceId,
        agentId: body.agent_id,
        taskId: body.task_id,
        assignmentType: body.assignment_type,
        humanUserId: body.human_user_id ?? null,
        state: 'pending'
      })
      .onConflictDoUpdate({
        target: [agentTaskAssignments.workspaceId, agentTaskAssignments.agentId, agentTaskAssignments.taskId],
        set: {
          assignmentType: body.assignment_type,
          humanUserId: body.human_user_id ?? null,
          updatedAt: new Date()
        }
      })
      .returning();

    await app.db.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'task.assigned',
      aggregateType: 'task',
      aggregateId: updatedTask.id,
      payload: {
        task_id: updatedTask.id,
        assignee_agent_id: body.agent_id,
        assignment_type: body.assignment_type,
        task: updatedTask,
        actor
      }
    });

    if (readAgentWebhookUrlFromConfig((agent as any).config)) {
      await notifyTaskAssigned({
        db: app.db,
        agentId: body.agent_id,
        taskId: updatedTask.id,
        task: {
          title: updatedTask.title,
          description: updatedTask.description,
          priority: typeof updatedTask.priority === 'number' ? updatedTask.priority : 0,
          dueAt: updatedTask.dueAt ? updatedTask.dueAt.toISOString() : null,
          status: updatedTask.status
        },
        assignmentType: body.assignment_type,
        humanUserId: body.human_user_id ?? null
      });
    }

    return { assignment: row };
  });

  app.patch('/agent-assignments/:id', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z
      .object({
        state: z.enum(['pending', 'in_progress', 'waiting_human', 'completed', 'failed']).optional(),
        agent_notes: z.string().optional(),
        human_feedback: z.string().optional()
      })
      .parse(req.body);

    const [row] = await app.db
      .update(agentTaskAssignments)
      .set({
        ...(body.state !== undefined && { state: body.state }),
        ...(body.agent_notes !== undefined && { agentNotes: body.agent_notes }),
        ...(body.human_feedback !== undefined && { humanFeedback: body.human_feedback }),
        updatedAt: new Date()
      })
      .where(and(eq(agentTaskAssignments.workspaceId, actor.workspaceId), eq(agentTaskAssignments.id, p.id)))
      .returning();

    if (!row) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Assignment not found' });
    return { assignment: row };
  });

  // --- Agent Runs ---
  app.get('/agent-runs', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        status: z.enum(['running', 'succeeded', 'failed', 'rolled_back']).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional().default(50)
      })
      .parse(req.query);

    const whereParts = [eq(agentRuns.workspaceId, actor.workspaceId)];
    if (q.status) whereParts.push(eq(agentRuns.status, q.status));

    const rows = await app.db
      .select()
      .from(agentRuns)
      .where(and(...whereParts))
      .orderBy(desc(agentRuns.startedAt))
      .limit(q.limit);

    return { agent_runs: rows };
  });

  app.get('/agent-runs/:id', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    const [row] = await app.db
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.workspaceId, actor.workspaceId), eq(agentRuns.id, p.id)))
      .limit(1);

    if (!row) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'AgentRun not found' });
    return { agent_run: row };
  });

  app.get('/agent-runs/:id/tool-calls', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    const [row] = await app.db
      .select({
        id: agentRuns.id,
        workspaceId: agentRuns.workspaceId,
        status: agentRuns.status,
        toolCalls: agentRuns.toolCalls,
        startedAt: agentRuns.startedAt,
        finishedAt: agentRuns.finishedAt
      })
      .from(agentRuns)
      .where(and(eq(agentRuns.workspaceId, actor.workspaceId), eq(agentRuns.id, p.id)))
      .limit(1);

    if (!row) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'AgentRun not found' });

    const toolCalls = (row.toolCalls as any[]) ?? [];

    // Calculate summary statistics
    const summary = {
      total_calls: toolCalls.length,
      successful_calls: toolCalls.filter((tc: any) => !tc.error).length,
      failed_calls: toolCalls.filter((tc: any) => tc.error).length,
      total_duration_ms: toolCalls.reduce((sum: number, tc: any) => sum + (tc.duration_ms ?? 0), 0)
    };

    return {
      agent_run_id: row.id,
      status: row.status,
      started_at: row.startedAt,
      finished_at: row.finishedAt,
      tool_calls: toolCalls,
      summary
    };
  });

  app.post('/agent-runs', async (req, reply) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const body = z
      .object({
        input_summary: z.string().optional().default(''),
        plan: z.any().optional().default({})
      })
      .parse(req.body ?? {});

    const [row] = await app.db
      .insert(agentRuns)
      .values({
        workspaceId: actor.workspaceId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        status: 'running',
        inputSummary: body.input_summary,
        plan: body.plan
      })
      .returning();

    if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create agent run' });

    await app.db.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'agent_run.started',
      aggregateType: 'agent_run',
      aggregateId: row.id,
      payload: { agent_run: row, actor }
    });

    reply.status(201);
    return { agent_run: row };
  });

  // MVP: allow agents to mark their runs as succeeded/failed and attach tool calls / artifacts.
  app.post('/agent-runs/:id/finish', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z
      .object({
        status: z.enum(['succeeded', 'failed']),
        tool_calls: z.array(z.any()).optional(),
        artifacts: z.array(z.any()).optional(),
        error: z.any().optional()
      })
      .parse(req.body ?? {});

    const out = await app.db.transaction(async (tx) => {
      const [before] = await tx
        .select()
        .from(agentRuns)
        .where(and(eq(agentRuns.workspaceId, actor.workspaceId), eq(agentRuns.id, p.id)))
        .limit(1);
      if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'AgentRun not found' });

      // Keep MVP simple: only the same actor that created the run (or a human approver) can finish it.
      const sameActor = before.actorType === actor.actorType && before.actorId === actor.actorId;
      if (!sameActor && actor.actorType !== 'human') {
        throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only the run owner (or human) can finish this run' });
      }

      if (before.status !== 'running') {
        return { before, after: before, notificationId: null as string | null };
      }

      const finishedAt = new Date();
      const [after] = await tx
        .update(agentRuns)
        .set({
          status: body.status,
          finishedAt,
          toolCalls: body.tool_calls ?? (before.toolCalls as any),
          artifacts: body.artifacts ?? (before.artifacts as any),
          error: body.error ?? (before.error as any)
        })
        .where(eq(agentRuns.id, before.id))
        .returning();

      const finalRun = after ?? before;

      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: body.status === 'failed' ? 'agent_run.failed' : 'agent_run.succeeded',
        aggregateType: 'agent_run',
        aggregateId: before.id,
        payload: { agent_run: finalRun, actor }
      });

      let notificationId: string | null = null;
      if (body.status === 'failed') {
        const settings = await loadWorkspaceNotificationSettingsRow(tx, actor.workspaceId);
        if ((settings as any).agentFailuresEnabled) {
          const runRecipient = before.actorType === 'human' ? before.actorId : null;
          if (runRecipient) {
            const notif = await upsertNotificationByDedupeKey({
              tx,
              workspaceId: actor.workspaceId,
              userId: runRecipient,
              type: 'agent_run_failed',
              resourceType: 'agent_run',
              resourceId: before.id,
              dedupeKey: `agent_run.failed:${before.id}`,
              payload: { agent_run_id: before.id }
            });
            if (notif) {
              notificationId = notif.id;
              await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
            }
          }
        }
      }

      return { before, after: finalRun, notificationId };
    });

    // Best-effort push dispatch for the newly created notification (if any).
    if (out.notificationId) {
      try {
        const provider = createPushProviderFromEnv();
        await dispatchPushForNotifications({ db: app.db, actor, provider, notificationIds: [out.notificationId] });
      } catch {
        // ignore
      }
    }

    return { agent_run: out.after };
  });

  app.post('/agent-runs/:id/rollback', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    const q = z.object({ dry_run: z.coerce.boolean().optional() }).parse(req.query);
    const isDryRun = q.dry_run === true;

    // Find latest applied changeset under this run.
    const csRows = await app.db
      .select()
      .from(changesets)
      .where(
        and(
          eq(changesets.workspaceId, actor.workspaceId),
          eq(changesets.agentRunId, p.id),
          eq(changesets.status, 'applied')
        )
      )
      .orderBy(desc(changesets.appliedAt))
      .limit(1);

    const cs = csRows[0];
    if (!cs) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'No applied ChangeSet found for AgentRun' });
    }

    const evRows = await app.db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.workspaceId, actor.workspaceId), eq(auditEvents.changesetId, cs.id)));

    const rollbackOps: Operation[] = [];

    for (const ev of evRows) {
      const before = ev.before as any;
      const after = ev.after as any;

      // Task operations
      if (ev.resourceType === 'task') {
        if (ev.eventType === 'task.created') {
          rollbackOps.push({ type: 'task.soft_delete', taskId: ev.resourceId });
          continue;
        }
        if (ev.eventType === 'task.deleted') {
          rollbackOps.push({ type: 'task.restore', taskId: ev.resourceId });
          continue;
        }
        if (ev.eventType === 'task.restored') {
          rollbackOps.push({ type: 'task.soft_delete', taskId: ev.resourceId });
          continue;
        }
        if (ev.eventType === 'task.updated') {
          const patch: any = {
            title: before.title,
            description: before.description,
            status: before.status,
            priority: before.priority,
            tags: before.tags,
            startAt: before.startAt ? new Date(before.startAt).toISOString() : null,
            dueAt: before.dueAt ? new Date(before.dueAt).toISOString() : null,
            estimatedMinutes: before.estimatedMinutes ?? null,
            listId: before.listId ?? null,
            parentTaskId: before.parentTaskId ?? null
          };
          rollbackOps.push({ type: 'task.update', taskId: ev.resourceId, patch });
          continue;
        }
      }

      // TimeBlock operations
      if (ev.resourceType === 'timeblock') {
        if (ev.eventType === 'timeblock.created') {
          rollbackOps.push({ type: 'timeblock.delete', timeblockId: ev.resourceId });
          continue;
        }
        if (ev.eventType === 'timeblock.updated') {
          rollbackOps.push({
            type: 'timeblock.update',
            timeblockId: ev.resourceId,
            patch: {
              title: before.title,
              startAt: before.startsAt || before.startAt,
              endAt: before.endsAt || before.endAt,
              taskId: before.taskId
            }
          });
          continue;
        }
      }

      // Reminder operations
      if (ev.resourceType === 'reminder') {
        if (ev.eventType === 'reminder.created') {
          rollbackOps.push({ type: 'reminder.cancel', reminderId: ev.resourceId });
          continue;
        }
      }

      // Task dependency operations
      if (ev.resourceType === 'task_dependency') {
        if (ev.eventType === 'task.dependency.added') {
          rollbackOps.push({
            type: 'task.dependency.remove',
            blockerTaskId: before.blockerTaskId,
            blockedTaskId: before.blockedTaskId
          });
          continue;
        }
      }

      // Task link operations
      if (ev.resourceType === 'task_link') {
        if (ev.eventType === 'task.link.added') {
          rollbackOps.push({
            type: 'task.link.remove',
            linkId: ev.resourceId
          });
          continue;
        }
      }

      // Task attachment operations
      if (ev.resourceType === 'task_attachment') {
        if (ev.eventType === 'task.attachment.added') {
          rollbackOps.push({
            type: 'task.attachment.remove',
            attachmentId: ev.resourceId
          });
          continue;
        }
      }

      // Task comment operations
      if (ev.resourceType === 'task_comment') {
        if (ev.eventType === 'task.comment.added') {
          rollbackOps.push({ type: 'task.comment.remove', commentId: ev.resourceId });
          continue;
        }
      }

      // Task assignee operations
      if (ev.resourceType === 'task_assignee') {
        if (ev.eventType === 'task.assigned') {
          rollbackOps.push({ type: 'task.assign', taskId: before.taskId, userId: null });
          continue;
        }
      }

      // Planning preference operations
      if (ev.resourceType === 'planning_preference') {
        if (ev.eventType === 'planning_preference.created') {
          rollbackOps.push({ type: 'planning_preference.delete', preferenceId: ev.resourceId });
          continue;
        }
        if (ev.eventType === 'planning_preference.updated') {
          rollbackOps.push({ type: 'planning_preference.update', preferenceId: ev.resourceId, patch: before });
          continue;
        }
      }

      // Unavailable time operations
      if (ev.resourceType === 'unavailable_time') {
        if (ev.eventType === 'unavailable_time.created') {
          rollbackOps.push({ type: 'unavailable_time.delete', unavailableId: ev.resourceId });
          continue;
        }
        if (ev.eventType === 'unavailable_time.updated') {
          rollbackOps.push({ type: 'unavailable_time.update', unavailableId: ev.resourceId, patch: before });
          continue;
        }
      }
    }

    if (rollbackOps.length === 0) {
      throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Nothing to rollback' });
    }

    // Propose rollback as a system-authored ChangeSet (still goes through policy/approval).
    const system = await getOrCreateSystemActor(app, actor.workspaceId);
    const idem = `rollback:${p.id}:${cs.id}`;

    const computedDiff = await computeDiff({
      db: app.db,
      workspaceId: actor.workspaceId,
      operations: rollbackOps
    });

    const policy = decidePolicy({ actorType: system.actorType, actorId: system.actorId, actorScopes: system.scopes, actorRole: null, operations: rollbackOps });
    if (policy.decision === 'DENY') {
      throw new ApiError({ code: 'POLICY_DENIED', statusCode: 403, message: policy.reason, details: { policy } });
    }

    // dry_run mode: return preview without creating changeset
    if (isDryRun) {
      return {
        dry_run: true,
        preview: {
          rolled_back_changeset_id: cs.id,
          operations_count: rollbackOps.length,
          operations: rollbackOps,
          computed_diff: computedDiff,
          policy: {
            decision: policy.decision,
            reason: policy.reason,
            risk_score: policy.riskScore
          },
          would_require_approval: policy.decision === 'REQUIRE_APPROVAL'
        }
      };
    }

    const created = await app.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(changesets)
        .values({
          workspaceId: actor.workspaceId,
          actorType: system.actorType,
          actorId: system.actorId,
          agentRunId: p.id,
          idempotencyKey: idem,
          operations: rollbackOps,
          computedDiff,
          riskScore: policy.riskScore,
          policyDecision: policy.decision,
          policyReason: `Rollback of changeset ${cs.id}: ${policy.reason}`,
          status: policy.decision === 'REQUIRE_APPROVAL' ? 'requires_approval' : 'proposed'
        })
        .returning();

      if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create rollback changeset' });

      if (policy.decision === 'REQUIRE_APPROVAL') {
        const appr = await createApprovalRowForChangeset({ tx, workspaceId: actor.workspaceId, changesetId: row.id, actor: system });

        await tx.insert(outboxEvents).values({
          workspaceId: actor.workspaceId,
          eventType: 'approval.created',
          aggregateType: 'approval',
          aggregateId: appr.id,
          payload: { approval_id: appr.id, changeset_id: row.id, actor: system }
        });

        const settings = await loadWorkspaceNotificationSettingsRow(tx, actor.workspaceId);
        if ((settings as any).approvalsEnabled) {
          const notif = await upsertNotificationByDedupeKey({
            tx,
            workspaceId: actor.workspaceId,
            type: 'approval',
            resourceType: 'approval',
            resourceId: appr.id,
            dedupeKey: `approval.created:${appr.id}`,
            payload: { approval_id: appr.id, changeset_id: row.id }
          });
          if (notif) await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor: system });
        }
      }

      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: 'agent_run.rollback_proposed',
        aggregateType: 'agent_run',
        aggregateId: p.id,
        payload: { agent_run_id: p.id, rollback_changeset_id: row.id, rolled_back_changeset_id: cs.id }
      });

      return row;
    });

    return { rollback_changeset: created };
  });

  // --- Workflows ---
  app.get('/workflows', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        enabled: z.coerce.boolean().optional(),
        limit: z.coerce.number().int().min(1).max(200).optional().default(50)
      })
      .parse(req.query);

    const whereParts: any[] = [eq(workflows.workspaceId, actor.workspaceId)];
    if (q.enabled !== undefined) whereParts.push(eq(workflows.enabled, q.enabled));

    const rows = await app.db
      .select()
      .from(workflows)
      .where(and(...whereParts))
      .orderBy(desc(workflows.createdAt))
      .limit(q.limit);

    return { workflows: rows };
  });

  app.get('/workflows/:id', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    const [row] = await app.db
      .select()
      .from(workflows)
      .where(and(eq(workflows.workspaceId, actor.workspaceId), eq(workflows.id, p.id)))
      .limit(1);

    if (!row) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Workflow not found' });
    return { workflow: row };
  });

  app.get('/workflow-runs', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        workflow_id: z.string().uuid().optional(),
        status: z.enum(['running', 'succeeded', 'failed']).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional().default(50)
      })
      .parse(req.query);

    const whereParts: any[] = [eq(workflowRuns.workspaceId, actor.workspaceId)];
    if (q.workflow_id) whereParts.push(eq(workflowRuns.workflowId, q.workflow_id));
    if (q.status) whereParts.push(eq(workflowRuns.status, q.status));

    const rows = await app.db
      .select()
      .from(workflowRuns)
      .where(and(...whereParts))
      .orderBy(desc(workflowRuns.startedAt))
      .limit(q.limit);

    return { workflow_runs: rows };
  });

  // --- SMTP Settings ---
  app.get('/smtp-settings', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const [row] = await app.db
      .select({
        id: smtpSettings.id,
        host: smtpSettings.host,
        port: smtpSettings.port,
        secure: smtpSettings.secure,
        username: smtpSettings.username,
        fromAddress: smtpSettings.fromAddress,
        fromName: smtpSettings.fromName,
        enabled: smtpSettings.enabled,
        createdAt: smtpSettings.createdAt,
        updatedAt: smtpSettings.updatedAt
        // Exclude password from response
      })
      .from(smtpSettings)
      .where(eq(smtpSettings.workspaceId, actor.workspaceId))
      .limit(1);

    return { smtp_settings: row ?? null };
  });

  app.post('/smtp-settings', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const body = z
      .object({
        host: z.string().min(1),
        port: z.coerce.number().int().min(1).max(65535).optional().default(587),
        secure: z.coerce.boolean().optional().default(false),
        username: z.string().optional(),
        password: z.string().optional(),
        fromAddress: z.string().email(),
        fromName: z.string().optional()
      })
      .parse(req.body ?? {});

    // Check if already exists
    const [existing] = await app.db
      .select()
      .from(smtpSettings)
      .where(eq(smtpSettings.workspaceId, actor.workspaceId))
      .limit(1);

    if (existing) {
      // Update existing
      const [updated] = await app.db
        .update(smtpSettings)
        .set({
          host: body.host,
          port: body.port,
          secure: body.secure,
          username: body.username ?? null,
          password: body.password ? encrypt(body.password) : existing.password, // Encrypt if new password provided
          fromAddress: body.fromAddress,
          fromName: body.fromName ?? null,
          updatedAt: new Date()
        })
        .where(eq(smtpSettings.id, existing.id))
        .returning();

      return {
        smtp_settings: {
          id: updated.id,
          host: updated.host,
          port: updated.port,
          secure: updated.secure,
          username: updated.username,
          fromAddress: updated.fromAddress,
          fromName: updated.fromName,
          enabled: updated.enabled
        }
      };
    }

    // Create new
    const [created] = await app.db
      .insert(smtpSettings)
      .values({
        workspaceId: actor.workspaceId,
        host: body.host,
        port: body.port,
        secure: body.secure,
        username: body.username ?? null,
        password: body.password ? encrypt(body.password) : null, // Encrypt password
        fromAddress: body.fromAddress,
        fromName: body.fromName ?? null
      })
      .returning();

    return {
      smtp_settings: {
        id: created.id,
        host: created.host,
        port: created.port,
        secure: created.secure,
        username: created.username,
        fromAddress: created.fromAddress,
        fromName: created.fromName,
        enabled: created.enabled
      }
    };
  });

  app.delete('/smtp-settings', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    await app.db.delete(smtpSettings).where(eq(smtpSettings.workspaceId, actor.workspaceId));

    return { success: true };
  });

  app.post('/smtp-settings:test', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const body = z
      .object({
        to: z.string().email()
      })
      .parse(req.body ?? {});

    const [smtpConfig] = await app.db
      .select()
      .from(smtpSettings)
      .where(eq(smtpSettings.workspaceId, actor.workspaceId))
      .limit(1);

    if (!smtpConfig) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'SMTP settings not configured' });
    }

    try {
      const transporter = nodemailer.createTransport({
        host: smtpConfig.host,
        port: smtpConfig.port ?? 587,
        secure: smtpConfig.secure ?? false,
        auth: smtpConfig.username
          ? { user: smtpConfig.username, pass: smtpConfig.password ? decrypt(smtpConfig.password) : '' }
          : undefined
      });

      await transporter.sendMail({
        from: smtpConfig.fromName
          ? `"${smtpConfig.fromName}" <${smtpConfig.fromAddress}>`
          : smtpConfig.fromAddress,
        to: body.to,
        subject: 'Task OS - SMTP 测试邮件',
        text: '这是一封测试邮件。如果您收到此邮件，说明 SMTP 配置正确。',
        html: '<p>这是一封测试邮件。</p><p>如果您收到此邮件，说明 SMTP 配置正确。</p>'
      });

      return { success: true, message: 'Test email sent successfully' };
    } catch (err: any) {
      throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: `Failed to send test email: ${err.message}` });
    }
  });

  // --- Email Deliveries ---
  app.get('/email-deliveries', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        status: z.enum(['pending', 'sent', 'failed']).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional().default(50),
        offset: z.coerce.number().int().min(0).optional().default(0)
      })
      .parse(req.query);

    const whereParts: any[] = [eq(emailDeliveries.workspaceId, actor.workspaceId)];
    if (q.status) whereParts.push(eq(emailDeliveries.status, q.status));

    const rows = await app.db
      .select()
      .from(emailDeliveries)
      .where(and(...whereParts))
      .orderBy(desc(emailDeliveries.createdAt))
      .limit(q.limit)
      .offset(q.offset);

    return { email_deliveries: rows };
  });

  // --- Webhook Signature Documentation ---
  app.get('/webhook-signature-info', async (req) => {
    // This endpoint is public - no auth required
    return {
      algorithm: 'HMAC-SHA256',
      header_name: 'X-Webhook-Signature',
      signature_prefix: 'sha256=',
      description: 'Task OS webhooks are signed using HMAC-SHA256 to ensure authenticity and integrity.',
      verification_steps: [
        '1. Extract the signature from the X-Webhook-Signature header (format: sha256=<hex>)',
        '2. Read the raw request body as a string',
        '3. Compute HMAC-SHA256 of the body using your webhook secret',
        '4. Compare the computed signature with the extracted signature (use constant-time comparison)'
      ],
      example_code: {
        nodejs: `const crypto = require('crypto');

function verifyWebhookSignature(body, signature, secret) {
  const expectedSignature = 'sha256=' +
    crypto.createHmac('sha256', secret)
      .update(body)
      .digest('hex');

  // Use timing-safe comparison
  return crypto.timingSafeEqual(
    Buffer.from(signature),
    Buffer.from(expectedSignature)
  );
}

// Express.js example
app.post('/webhook', (req, res) => {
  const signature = req.headers['x-webhook-signature'];
  const body = JSON.stringify(req.body); // or use raw body

  if (!verifyWebhookSignature(body, signature, process.env.WEBHOOK_SECRET)) {
    return res.status(401).json({ error: 'Invalid signature' });
  }

  // Process webhook
  console.log('Webhook payload:', req.body);
  res.json({ received: true });
});`,
        python: `import hmac
import hashlib

def verify_webhook_signature(body: bytes, signature: str, secret: str) -> bool:
    expected = 'sha256=' + hmac.new(
        secret.encode(),
        body,
        hashlib.sha256
    ).hexdigest()

    # Use timing-safe comparison
    return hmac.compare_digest(signature, expected)

# Flask example
@app.route('/webhook', methods=['POST'])
def webhook():
    signature = request.headers.get('X-Webhook-Signature', '')
    body = request.get_data()  # Raw body

    if not verify_webhook_signature(body, signature, os.environ['WEBHOOK_SECRET']):
        return jsonify({'error': 'Invalid signature'}), 401

    # Process webhook
    payload = request.get_json()
    print('Webhook payload:', payload)
    return jsonify({'received': True})`
      },
      headers: {
        'X-Webhook-Signature': 'HMAC-SHA256 signature (sha256=<hex>)',
        'X-Webhook-Event': 'Event type (e.g., task.created, approval.approved)',
        'X-Webhook-Delivery': 'Unique delivery ID for tracking and idempotency'
      },
      payload_format: {
        id: 'Unique identifier for this webhook delivery',
        eventType: 'The type of event that triggered the webhook',
        timestamp: 'ISO 8601 timestamp when the webhook was sent',
        data: 'The actual event payload (varies by event type)'
      },
      retry_policy: {
        max_attempts: 5,
        backoff: 'Exponential (1s, 2s, 4s, 8s, ...)',
        max_backoff: '1 hour'
      }
    };
  });

  // --- Webhook Subscriptions ---
  app.get('/webhook-subscriptions', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        enabled: z.coerce.boolean().optional(),
        limit: z.coerce.number().int().min(1).max(200).optional().default(50)
      })
      .parse(req.query);

    const whereParts: any[] = [eq(webhookSubscriptions.workspaceId, actor.workspaceId)];
    if (q.enabled !== undefined) whereParts.push(eq(webhookSubscriptions.enabled, q.enabled));

    const rows = await app.db
      .select()
      .from(webhookSubscriptions)
      .where(and(...whereParts))
      .orderBy(desc(webhookSubscriptions.createdAt))
      .limit(q.limit);

    // Don't expose secrets in list view
    const safeRows = rows.map((r) => ({ ...r, secret: '***' }));

    return { webhook_subscriptions: safeRows };
  });

  app.get('/webhook-subscriptions/:id', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const p = z.object({ id: z.string().uuid() }).parse(req.params);
    const [row] = await app.db
      .select()
      .from(webhookSubscriptions)
      .where(and(eq(webhookSubscriptions.workspaceId, actor.workspaceId), eq(webhookSubscriptions.id, p.id)))
      .limit(1);

    if (!row) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Webhook subscription not found' });
    // Don't expose secret in detail view either
    return { webhook_subscription: { ...row, secret: '***' } };
  });

  app.get('/webhook-deliveries', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z
      .object({
        subscription_id: z.string().uuid().optional(),
        status: z.enum(['pending', 'delivered', 'failed']).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional().default(50)
      })
      .parse(req.query);

    const whereParts: any[] = [eq(webhookDeliveries.workspaceId, actor.workspaceId)];
    if (q.subscription_id) whereParts.push(eq(webhookDeliveries.subscriptionId, q.subscription_id));
    if (q.status) whereParts.push(eq(webhookDeliveries.status, q.status));

    const rows = await app.db
      .select()
      .from(webhookDeliveries)
      .where(and(...whereParts))
      .orderBy(desc(webhookDeliveries.createdAt))
      .limit(q.limit);

    return { webhook_deliveries: rows };
  });

  // Webhook replay - manually retry a failed delivery
  app.post('/webhook-deliveries/:id/replay', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    if (!actorIsAdminOrOwner(actor)) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only admins/owners can replay webhooks' });
    }

    const p = z.object({ id: z.string().uuid() }).parse(req.params);

    // Get the delivery record
    const [delivery] = await app.db
      .select()
      .from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.workspaceId, actor.workspaceId), eq(webhookDeliveries.id, p.id)))
      .limit(1);

    if (!delivery) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Webhook delivery not found' });
    }

    // Get the subscription
    const [sub] = await app.db
      .select()
      .from(webhookSubscriptions)
      .where(eq(webhookSubscriptions.id, delivery.subscriptionId))
      .limit(1);

    if (!sub || !sub.enabled) {
      throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Webhook subscription not found or disabled' });
    }

    // Get the original event payload
    let payload: any = {};
    if (delivery.outboxEventId) {
      const [event] = await app.db
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.id, delivery.outboxEventId))
        .limit(1);
      payload = event?.payload ?? {};
    }

    const webhookPayload = {
      id: delivery.id,
      eventType: delivery.eventType,
      timestamp: new Date().toISOString(),
      data: payload,
      replay: true,
      original_created_at: delivery.createdAt
    };

    const body = JSON.stringify(webhookPayload);
    const signature = createHmac('sha256', sub.secret).update(body).digest('hex');
    const now = new Date();

    try {
      const res = await fetch(sub.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': `sha256=${signature}`,
          'X-Webhook-Event': delivery.eventType,
          'X-Webhook-Delivery': delivery.id,
          'X-Webhook-Replay': 'true'
        },
        body,
        signal: AbortSignal.timeout(10000)
      });

      if (res.ok) {
        const [updated] = await app.db
          .update(webhookDeliveries)
          .set({
            status: 'delivered',
            lastError: null,
            responseStatus: res.status,
            updatedAt: now
          })
          .where(eq(webhookDeliveries.id, delivery.id))
          .returning();

        incCounter('webhook_deliveries_sent', {}, 1);

        return { success: true, delivery: updated };
      } else {
        const errorText = await res.text().catch(() => '');
        const [updated] = await app.db
          .update(webhookDeliveries)
          .set({
            lastError: `HTTP ${res.status}: ${errorText.slice(0, 500)}`,
            updatedAt: now
          })
          .where(eq(webhookDeliveries.id, delivery.id))
          .returning();

        incCounter('webhook_deliveries_failed', {}, 1);

        return {
          success: false,
          error: `HTTP ${res.status}`,
          delivery: updated
        };
      }
    } catch (err: any) {
      const [updated] = await app.db
        .update(webhookDeliveries)
        .set({
          lastError: err?.message ?? 'Unknown error',
          updatedAt: now
        })
        .where(eq(webhookDeliveries.id, delivery.id))
        .returning();

      incCounter('webhook_deliveries_failed', {}, 1);

      return {
        success: false,
        error: err?.message ?? 'Unknown error',
        delivery: updated
      };
    }
  });

  // --- Planning (Agent-first helpers) ---
  // "Plan today": propose a batch of TimeBlocks for tasks due today + overdue within a work window.
  // This is intentionally heuristic and produces a ChangeSet so policy/approval/audit remain the source of truth.
  app.post('/planning/today:propose', async (req, reply) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const body = PlanTodayBody.parse(req.body ?? {});
    const zone = body.tzid;
    const localDate = body.date ?? DateTime.now().setZone(zone).toISODate();
    if (!localDate) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid date' });
    }

    req.log.info(
      {
        actor_type: actor.actorType,
        actor_id: actor.actorId,
        workspace_id: actor.workspaceId,
        idempotency_key: body.idempotency_key,
        dry_run: body.dry_run,
        date: localDate,
        tzid: zone
      },
      'planning.today.propose'
    );

    // Idempotency: match ChangeSet semantics (actor-scoped).
    const existing = await app.db
      .select()
      .from(changesets)
      .where(
        and(
          eq(changesets.workspaceId, actor.workspaceId),
          eq(changesets.actorType, actor.actorType),
          eq(changesets.actorId, actor.actorId),
          eq(changesets.idempotencyKey, body.idempotency_key)
        )
      )
      .limit(1);
    if (existing[0]) {
      const cs = existing[0];
      const run = cs.agentRunId
        ? (
            await app.db
              .select()
              .from(agentRuns)
              .where(and(eq(agentRuns.workspaceId, actor.workspaceId), eq(agentRuns.id, cs.agentRunId)))
              .limit(1)
          )[0]
        : null;
      return { changeset: cs, agent_run: run ?? null, plan: (run as any)?.plan ?? null };
    }

    // Compute day boundaries + work window in the configured zone.
    const dayStartLocal = DateTime.fromISO(localDate, { zone }).startOf('day');
    if (!dayStartLocal.isValid) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid date/tzid' });
    }
    const dayEndLocal = dayStartLocal.endOf('day');

    const workStartLocal = DateTime.fromISO(`${localDate}T${body.work_start}`, { zone });
    const workEndLocal = DateTime.fromISO(`${localDate}T${body.work_end}`, { zone });
    if (!workStartLocal.isValid || !workEndLocal.isValid) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid work_start/work_end' });
    }
    if (workEndLocal <= workStartLocal) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'work_end must be after work_start' });
    }

    type VDT = DateTime<true>;
    const dayStart = dayStartLocal as unknown as VDT;
    const dayEnd = dayEndLocal as unknown as VDT;
    const workStart = workStartLocal as unknown as VDT;
    const workEnd = workEndLocal as unknown as VDT;

    // Candidate tasks (non-recurring tasks only; recurring instances are handled separately in MVP).
    const taskRows = await app.db
      .select({
        id: tasks.id,
        title: tasks.title,
        dueAt: tasks.dueAt,
        estimatedMinutes: tasks.estimatedMinutes,
        priority: tasks.priority
      })
      .from(tasks)
      .where(
        and(
          eq(tasks.workspaceId, actor.workspaceId),
          isNull(tasks.deletedAt),
          isNull(tasks.rrule),
          inArray(tasks.status, ['todo', 'doing']),
          isNotNull(tasks.dueAt),
          lte(tasks.dueAt, dayEnd.toUTC().toJSDate()),
          (actor.actorType === 'human' || actor.actorType === 'integration') && !actorIsAdminOrOwner(actor)
            ? sql`(
                ${tasks.listId} is null
                or exists (
                  select 1 from lists l
                  where l.workspace_id = ${actor.workspaceId}
                    and l.id = ${tasks.listId}
                    and l.access = 'workspace'
                )
                or exists (
                  select 1 from list_members lm
                  where lm.workspace_id = ${actor.workspaceId}
                    and lm.list_id = ${tasks.listId}
                    and lm.user_id = ${actor.actorId}
                )
              )`
            : sql`true`
        )
      )
      .limit(500);

    const candidates = taskRows
      .map((t) => ({
        ...t,
        dueAtIso: t.dueAt ? new Date(t.dueAt as any).toISOString() : null,
        dueAtLocal: t.dueAt ? DateTime.fromJSDate(t.dueAt as any, { zone: 'utc' }).setZone(zone) : null
      }))
      .filter((t) => {
        if (!t.dueAtLocal || !t.dueAtLocal.isValid) return false;
        const isOverdue = t.dueAtLocal < dayStart;
        const isToday = t.dueAtLocal >= dayStart && t.dueAtLocal <= dayEnd;
        if (isOverdue && !body.include_overdue) return false;
        if (isToday && !body.include_today) return false;
        // (due <= dayEnd) already ensured by query.
        return isOverdue || isToday;
      })
      .sort((a, b) => {
        const da = a.dueAtIso ?? '';
        const db = b.dueAtIso ?? '';
        if (da !== db) return da.localeCompare(db);
        const pa = Number.isFinite(a.priority as any) ? Number(a.priority) : 0;
        const pb = Number.isFinite(b.priority as any) ? Number(b.priority) : 0;
        return pb - pa;
      })
      .slice(0, body.max_tasks);

    // Existing TimeBlocks within the day (for avoiding overlaps and optional de-dupe).
    const tbRows = await app.db
      .select()
      .from(timeBlocks)
      .where(
        and(
          eq(timeBlocks.workspaceId, actor.workspaceId),
          lt(timeBlocks.startAt, dayEnd.toUTC().toJSDate()),
          gt(timeBlocks.endAt, dayStart.toUTC().toJSDate())
        )
      )
      .orderBy(timeBlocks.startAt);

    const alreadyTimeblocked = new Set<string>();
    for (const b of tbRows) {
      if (!b.taskId) continue;
      const s = DateTime.fromJSDate(b.startAt as any, { zone: 'utc' }).setZone(zone);
      const e = DateTime.fromJSDate(b.endAt as any, { zone: 'utc' }).setZone(zone);
      if (!s.isValid || !e.isValid) continue;
      // Only count it as "already timeblocked" if it overlaps the work window.
      if (e <= workStart) continue;
      if (s >= workEnd) continue;
      alreadyTimeblocked.add(b.taskId);
    }

    const busy: Array<{ start: VDT; end: VDT }> = [];
    for (const b of tbRows) {
      const s = DateTime.fromJSDate(b.startAt as any, { zone: 'utc' }).setZone(zone);
      const e = DateTime.fromJSDate(b.endAt as any, { zone: 'utc' }).setZone(zone);
      if (!s.isValid || !e.isValid) continue;
      busy.push({ start: s as unknown as VDT, end: e as unknown as VDT });
    }
    busy.sort((a, b) => a.start.toMillis() - b.start.toMillis());

    type Slot = { start: VDT; end: VDT };
    const slots: Slot[] = [];
    let cursor: VDT = workStart;
    for (const b of busy) {
      if (b.end <= cursor) continue;
      if (b.start > cursor) {
        const slotEnd: VDT = b.start < workEnd ? b.start : workEnd;
        if (slotEnd > cursor) slots.push({ start: cursor, end: slotEnd });
      }
      if (b.end > cursor) cursor = b.end;
      if (cursor >= workEnd) break;
    }
    if (cursor < workEnd) {
      slots.push({ start: cursor, end: workEnd });
    }

    function placeInSlots(minutes: number): { start: VDT; end: VDT } | null {
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i]!;
        const end = slot.start.plus({ minutes });
        if (end <= slot.end) {
          const start = slot.start;
          slot.start = end as unknown as VDT;
          if (slot.start >= slot.end) slots.splice(i, 1);
          return { start, end: end as unknown as VDT };
        }
      }
      return null;
    }

    const scheduled: Array<{ task_id: string; title: string; startAt: string; endAt: string; minutes: number }> = [];
    const skipped: Array<{ task_id: string; title: string; reason: string }> = [];
    const operations: Operation[] = [];

    for (const t of candidates) {
      if (body.skip_already_timeblocked && alreadyTimeblocked.has(t.id)) {
        skipped.push({ task_id: t.id, title: t.title, reason: 'already_timeblocked' });
        continue;
      }

      const minutes = Number.isFinite(t.estimatedMinutes as any) && (t.estimatedMinutes as any) > 0
        ? Number(t.estimatedMinutes)
        : body.default_task_minutes;

      const placement = placeInSlots(minutes);
      if (!placement) {
        skipped.push({ task_id: t.id, title: t.title, reason: 'no_space' });
        continue;
      }

      const startAtUtcIso = placement.start.toUTC().toISO();
      const endAtUtcIso = placement.end.toUTC().toISO();
      if (!startAtUtcIso || !endAtUtcIso) {
        skipped.push({ task_id: t.id, title: t.title, reason: 'time_invalid' });
        continue;
      }

      const tbId = randomUUID();
      operations.push({
        type: 'timeblock.create',
        timeblock: { id: tbId, taskId: t.id, title: t.title, startAt: startAtUtcIso, endAt: endAtUtcIso }
      });
      scheduled.push({ task_id: t.id, title: t.title, startAt: startAtUtcIso, endAt: endAtUtcIso, minutes });
    }

    if (operations.length === 0) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Nothing to schedule (no eligible tasks or no free time in the work window)'
      });
    }

    const plan = {
      kind: 'plan_today',
      date: localDate,
      tzid: zone,
      work_start: body.work_start,
      work_end: body.work_end,
      scheduled,
      skipped
    };

    await authorizeOperationsForActor(app.db, actor, operations);

    const computedDiff = await computeDiff({
      db: app.db,
      workspaceId: actor.workspaceId,
      operations
    });

    const policy = decidePolicy({ actorType: actor.actorType, actorId: actor.actorId, actorScopes: actor.scopes, actorRole: (actor as any).role ?? null, operations });
    if (policy.decision === 'DENY') {
      throw new ApiError({ code: 'POLICY_DENIED', statusCode: 403, message: policy.reason, details: { policy } });
    }

    const policyReason = `Plan Today (${localDate}): ${policy.reason}`;

    if (body.dry_run) {
      return {
        plan,
        changeset: {
          id: 'dry_run',
          workspaceId: actor.workspaceId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentRunId: null,
          idempotencyKey: body.idempotency_key,
          operations,
          computedDiff,
          riskScore: policy.riskScore,
          policyDecision: policy.decision,
          policyReason,
          status: policy.decision === 'REQUIRE_APPROVAL' ? 'requires_approval' : 'proposed',
          appliedAt: null,
          createdAt: nowIso(),
          updatedAt: nowIso()
        }
      };
    }

    const created = await app.db.transaction(async (tx) => {
      const [run] = await tx
        .insert(agentRuns)
        .values({
          workspaceId: actor.workspaceId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          status: 'running',
          inputSummary: `Plan Today (${localDate}, ${body.work_start}-${body.work_end} ${zone})`,
          plan: { kind: 'plan_today', date: localDate, tzid: zone, work_start: body.work_start, work_end: body.work_end }
        })
        .returning();
      if (!run) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create agent run' });

      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: 'agent_run.started',
        aggregateType: 'agent_run',
        aggregateId: run.id,
        payload: { agent_run: run, actor }
      });

      const [row] = await tx
        .insert(changesets)
        .values({
          workspaceId: actor.workspaceId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentRunId: run.id,
          idempotencyKey: body.idempotency_key,
          operations,
          computedDiff,
          riskScore: policy.riskScore,
          policyDecision: policy.decision,
          policyReason,
          status: policy.decision === 'REQUIRE_APPROVAL' ? 'requires_approval' : 'proposed'
        })
        .returning();

      if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create changeset' });

      if (policy.decision === 'REQUIRE_APPROVAL') {
        const appr = await createApprovalRowForChangeset({ tx, workspaceId: actor.workspaceId, changesetId: row.id, actor });

        await tx.insert(outboxEvents).values({
          workspaceId: actor.workspaceId,
          eventType: 'approval.created',
          aggregateType: 'approval',
          aggregateId: appr.id,
          payload: { approval_id: appr.id, changeset_id: row.id, actor }
        });

        const settings = await loadWorkspaceNotificationSettingsRow(tx, actor.workspaceId);
        if ((settings as any).approvalsEnabled) {
          const notif = await upsertNotificationByDedupeKey({
            tx,
            workspaceId: actor.workspaceId,
            type: 'approval',
            resourceType: 'approval',
            resourceId: appr.id,
            dedupeKey: `approval.created:${appr.id}`,
            payload: { approval_id: appr.id, changeset_id: row.id }
          });
          if (notif) await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
        }
      }

      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: 'changeset.proposed',
        aggregateType: 'changeset',
        aggregateId: row.id,
        payload: { changeset: row, actor }
      });

      const [updated] = await tx
        .update(agentRuns)
        .set({
          status: 'succeeded',
          finishedAt: new Date(),
          plan,
          artifacts: [
            { type: 'changeset', changeset_id: row.id },
            { type: 'plan_summary', scheduled: scheduled.length, skipped: skipped.length }
          ]
        })
        .where(and(eq(agentRuns.workspaceId, actor.workspaceId), eq(agentRuns.id, run.id)))
        .returning();

      const finalRun = updated ?? run;

      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: 'agent_run.succeeded',
        aggregateType: 'agent_run',
        aggregateId: run.id,
        payload: { agent_run: finalRun, actor, changeset_id: row.id }
      });

      return { agent_run: finalRun, changeset: row };
    });

    reply.status(201);
    return { plan, agent_run: created.agent_run, changeset: created.changeset };
  });

  // "Plan week": propose a batch of TimeBlocks for tasks due within a week-range (+ optional overdue) across daily work windows.
  // Like Plan Today, this is intentionally heuristic and produces a ChangeSet so policy/approval/audit remain the source of truth.
  app.post('/planning/week:propose', async (req, reply) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const body = PlanWeekBody.parse(req.body ?? {});
    const zone = body.tzid;
    const localWeekStart = body.week_start ?? DateTime.now().setZone(zone).toISODate();
    if (!localWeekStart) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid week_start' });
    }

    req.log.info(
      {
        actor_type: actor.actorType,
        actor_id: actor.actorId,
        workspace_id: actor.workspaceId,
        idempotency_key: body.idempotency_key,
        dry_run: body.dry_run,
        week_start: localWeekStart,
        tzid: zone,
        days: body.days
      },
      'planning.week.propose'
    );

    // Idempotency: match ChangeSet semantics (actor-scoped).
    const existing = await app.db
      .select()
      .from(changesets)
      .where(
        and(
          eq(changesets.workspaceId, actor.workspaceId),
          eq(changesets.actorType, actor.actorType),
          eq(changesets.actorId, actor.actorId),
          eq(changesets.idempotencyKey, body.idempotency_key)
        )
      )
      .limit(1);
    if (existing[0]) {
      const cs = existing[0];
      const run = cs.agentRunId
        ? (
            await app.db
              .select()
              .from(agentRuns)
              .where(and(eq(agentRuns.workspaceId, actor.workspaceId), eq(agentRuns.id, cs.agentRunId)))
              .limit(1)
          )[0]
        : null;
      return { changeset: cs, agent_run: run ?? null, plan: (run as any)?.plan ?? null };
    }

    const rangeStartLocal0 = DateTime.fromISO(localWeekStart, { zone }).startOf('day');
    if (!rangeStartLocal0.isValid) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid week_start/tzid' });
    }

    const rangeEndLocal0 = rangeStartLocal0.plus({ days: body.days }).minus({ milliseconds: 1 });
    const nowLocal = DateTime.now().setZone(zone);
    if (!nowLocal.isValid) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid tzid' });
    }
    const todayStartLocal = nowLocal.startOf('day');

    const planningStartLocal = body.start_from_today && todayStartLocal > rangeStartLocal0
      ? todayStartLocal
      : rangeStartLocal0;
    const planningEndLocal = rangeEndLocal0;

    if (planningStartLocal > planningEndLocal) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Nothing to schedule (planning range is in the past)'
      });
    }

    // Pre-validate work window formatting.
    const workStartProbe = DateTime.fromISO(`${localWeekStart}T${body.work_start}`, { zone });
    const workEndProbe = DateTime.fromISO(`${localWeekStart}T${body.work_end}`, { zone });
    if (!workStartProbe.isValid || !workEndProbe.isValid) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid work_start/work_end' });
    }
    if (workEndProbe <= workStartProbe) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'work_end must be after work_start' });
    }

    type VDT = DateTime<true>;
    const rangeStart = rangeStartLocal0 as unknown as VDT;
    const rangeEnd = rangeEndLocal0 as unknown as VDT;
    const planStart = planningStartLocal as unknown as VDT;
    const planEnd = planningEndLocal as unknown as VDT;

    // Candidate tasks (non-recurring tasks only; recurring instances are handled separately in MVP).
    const taskWhereParts: any[] = [
      eq(tasks.workspaceId, actor.workspaceId),
      isNull(tasks.deletedAt),
      isNull(tasks.rrule),
      inArray(tasks.status, ['todo', 'doing']),
      isNotNull(tasks.dueAt),
      lte(tasks.dueAt, planEnd.toUTC().toJSDate())
    ];
    if (body.list_id) {
      taskWhereParts.push(eq(tasks.listId, body.list_id));
      await requireListAccess(app.db, actor, body.list_id, 'read');
    } else if ((actor.actorType === 'human' || actor.actorType === 'integration') && !actorIsAdminOrOwner(actor)) {
      taskWhereParts.push(
        sql`(
          ${tasks.listId} is null
          or exists (
            select 1 from lists l
            where l.workspace_id = ${actor.workspaceId}
              and l.id = ${tasks.listId}
              and l.access = 'workspace'
          )
          or exists (
            select 1 from list_members lm
            where lm.workspace_id = ${actor.workspaceId}
              and lm.list_id = ${tasks.listId}
              and lm.user_id = ${actor.actorId}
          )
        )`
      );
    }

    const taskRows = await app.db
      .select({
        id: tasks.id,
        title: tasks.title,
        dueAt: tasks.dueAt,
        estimatedMinutes: tasks.estimatedMinutes,
        priority: tasks.priority
      })
      .from(tasks)
      .where(and(...taskWhereParts))
      .limit(2000);

    const candidates = taskRows
      .map((t) => ({
        ...t,
        dueAtIso: t.dueAt ? new Date(t.dueAt as any).toISOString() : null,
        dueAtLocal: t.dueAt ? DateTime.fromJSDate(t.dueAt as any, { zone: 'utc' }).setZone(zone) : null
      }))
      .filter((t) => {
        if (!t.dueAtLocal || !t.dueAtLocal.isValid) return false;
        const isOverdue = t.dueAtLocal < planStart;
        const isInRange = t.dueAtLocal >= planStart && t.dueAtLocal <= planEnd;
        if (isOverdue && !body.include_overdue) return false;
        if (isInRange && !body.include_within_range) return false;
        return isOverdue || isInRange;
      })
      .sort((a, b) => {
        const da = a.dueAtIso ?? '';
        const db = b.dueAtIso ?? '';
        if (da !== db) return da.localeCompare(db);
        const pa = Number.isFinite(a.priority as any) ? Number(a.priority) : 0;
        const pb = Number.isFinite(b.priority as any) ? Number(b.priority) : 0;
        return pb - pa;
      })
      .slice(0, body.max_tasks);

    // Existing TimeBlocks within the planning range (for avoiding overlaps and optional de-dupe).
    const tbRows = await app.db
      .select()
      .from(timeBlocks)
      .where(
        and(
          eq(timeBlocks.workspaceId, actor.workspaceId),
          lt(timeBlocks.startAt, rangeEnd.toUTC().toJSDate()),
          gt(timeBlocks.endAt, rangeStart.toUTC().toJSDate())
        )
      )
      .orderBy(timeBlocks.startAt);

    // Build day boundaries for each planned day.
    const days: Array<{ date: string; dayStart: VDT; dayEnd: VDT; workStart: VDT; workEnd: VDT }> = [];
    for (let i = 0; i < body.days; i++) {
      const d0 = rangeStart.plus({ days: i });
      const date = d0.toISODate();
      if (!date) continue;
      const dayStartLocal = DateTime.fromISO(date, { zone }).startOf('day');
      const dayEndLocal = dayStartLocal.endOf('day');
      const wStart0 = DateTime.fromISO(`${date}T${body.work_start}`, { zone });
      const wEnd0 = DateTime.fromISO(`${date}T${body.work_end}`, { zone });
      if (!dayStartLocal.isValid || !dayEndLocal.isValid || !wStart0.isValid || !wEnd0.isValid) continue;

      let wStart = wStart0;
      const wEnd = wEnd0;
      // If planning starts today, avoid placing blocks earlier than "now" within today's window.
      if (body.clamp_start_to_now && dayStartLocal.equals(todayStartLocal)) {
        if (nowLocal > wStart && nowLocal < wEnd) {
          wStart = nowLocal;
        }
      }

      days.push({
        date,
        dayStart: dayStartLocal as unknown as VDT,
        dayEnd: dayEndLocal as unknown as VDT,
        workStart: wStart as unknown as VDT,
        workEnd: wEnd as unknown as VDT
      });
    }

    const alreadyTimeblocked = new Set<string>();
    const busyByDate = new Map<string, Array<{ start: VDT; end: VDT }>>();
    for (const d of days) busyByDate.set(d.date, []);

    for (const b of tbRows) {
      const s0 = DateTime.fromJSDate(b.startAt as any, { zone: 'utc' }).setZone(zone);
      const e0 = DateTime.fromJSDate(b.endAt as any, { zone: 'utc' }).setZone(zone);
      if (!s0.isValid || !e0.isValid) continue;
      const s = s0 as unknown as VDT;
      const e = e0 as unknown as VDT;

      for (const d of days) {
        if (e <= d.dayStart) continue;
        if (s >= d.dayEnd) continue;
        const segStart = s > d.dayStart ? s : d.dayStart;
        const segEnd = e < d.dayEnd ? e : d.dayEnd;
        if (segEnd <= segStart) continue;
        busyByDate.get(d.date)!.push({ start: segStart, end: segEnd });

        if (b.taskId) {
          // Only count it as "already timeblocked" if it overlaps the work window for that day.
          if (!(segEnd <= d.workStart || segStart >= d.workEnd)) {
            alreadyTimeblocked.add(b.taskId);
          }
        }
      }
    }

    type Slot = { start: VDT; end: VDT };
    const slotsByDate = new Map<string, Slot[]>();
    for (const d of days) {
      // Skip past local days if requested.
      if (body.start_from_today && d.dayStart < planStart) {
        slotsByDate.set(d.date, []);
        continue;
      }

      const busy = (busyByDate.get(d.date) ?? []).slice().sort((a, b) => a.start.toMillis() - b.start.toMillis());
      const slots: Slot[] = [];
      let cursor: VDT = d.workStart;
      for (const b of busy) {
        if (b.end <= cursor) continue;
        if (b.start > cursor) {
          const slotEnd: VDT = b.start < d.workEnd ? b.start : d.workEnd;
          if (slotEnd > cursor) slots.push({ start: cursor, end: slotEnd });
        }
        if (b.end > cursor) cursor = b.end;
        if (cursor >= d.workEnd) break;
      }
      if (cursor < d.workEnd) {
        slots.push({ start: cursor, end: d.workEnd });
      }
      slotsByDate.set(d.date, slots);
    }

    function placeInSlots(slots: Slot[], minutes: number): { start: VDT; end: VDT } | null {
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i]!;
        const end = slot.start.plus({ minutes });
        if (end <= slot.end) {
          const start = slot.start;
          slot.start = end as unknown as VDT;
          if (slot.start >= slot.end) slots.splice(i, 1);
          return { start, end: end as unknown as VDT };
        }
      }
      return null;
    }

    const scheduled: Array<{
      task_id: string;
      title: string;
      startAt: string;
      endAt: string;
      minutes: number;
      local_date: string;
    }> = [];
    const skipped: Array<{ task_id: string; title: string; reason: string }> = [];
    const operations: Operation[] = [];

    for (const t of candidates) {
      if (body.skip_already_timeblocked && alreadyTimeblocked.has(t.id)) {
        skipped.push({ task_id: t.id, title: t.title, reason: 'already_timeblocked' });
        continue;
      }

      const minutes = Number.isFinite(t.estimatedMinutes as any) && (t.estimatedMinutes as any) > 0
        ? Number(t.estimatedMinutes)
        : body.default_task_minutes;

      let placed: { start: VDT; end: VDT; date: string } | null = null;
      for (const d of days) {
        if (body.start_from_today && d.dayStart < planStart) continue;
        const slots = slotsByDate.get(d.date) ?? [];
        const p = placeInSlots(slots, minutes);
        if (p) {
          placed = { ...p, date: d.date };
          break;
        }
      }

      if (!placed) {
        skipped.push({ task_id: t.id, title: t.title, reason: 'no_space' });
        continue;
      }

      const startAtUtcIso = placed.start.toUTC().toISO();
      const endAtUtcIso = placed.end.toUTC().toISO();
      if (!startAtUtcIso || !endAtUtcIso) {
        skipped.push({ task_id: t.id, title: t.title, reason: 'time_invalid' });
        continue;
      }

      const tbId = randomUUID();
      operations.push({
        type: 'timeblock.create',
        timeblock: { id: tbId, taskId: t.id, title: t.title, startAt: startAtUtcIso, endAt: endAtUtcIso }
      });
      scheduled.push({
        task_id: t.id,
        title: t.title,
        startAt: startAtUtcIso,
        endAt: endAtUtcIso,
        minutes,
        local_date: placed.date
      });
    }

    if (operations.length === 0) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Nothing to schedule (no eligible tasks or no free time in the planning range)'
      });
    }

    const plan = {
      kind: 'plan_week',
      week_start: localWeekStart,
      tzid: zone,
      days: body.days,
      work_start: body.work_start,
      work_end: body.work_end,
      scheduled,
      skipped
    };

    await authorizeOperationsForActor(app.db, actor, operations);

    const computedDiff = await computeDiff({
      db: app.db,
      workspaceId: actor.workspaceId,
      operations
    });

    const policy = decidePolicy({ actorType: actor.actorType, actorId: actor.actorId, actorScopes: actor.scopes, actorRole: (actor as any).role ?? null, operations });
    if (policy.decision === 'DENY') {
      throw new ApiError({ code: 'POLICY_DENIED', statusCode: 403, message: policy.reason, details: { policy } });
    }

    const policyReason = `Plan Week (${localWeekStart}, ${body.days}d): ${policy.reason}`;

    if (body.dry_run) {
      return {
        plan,
        changeset: {
          id: 'dry_run',
          workspaceId: actor.workspaceId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentRunId: null,
          idempotencyKey: body.idempotency_key,
          operations,
          computedDiff,
          riskScore: policy.riskScore,
          policyDecision: policy.decision,
          policyReason,
          status: policy.decision === 'REQUIRE_APPROVAL' ? 'requires_approval' : 'proposed',
          appliedAt: null,
          createdAt: nowIso(),
          updatedAt: nowIso()
        }
      };
    }

    const created = await app.db.transaction(async (tx) => {
      const [run] = await tx
        .insert(agentRuns)
        .values({
          workspaceId: actor.workspaceId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          status: 'running',
          inputSummary: `Plan Week (${localWeekStart}, ${body.days}d, ${body.work_start}-${body.work_end} ${zone})`,
          plan: {
            kind: 'plan_week',
            week_start: localWeekStart,
            tzid: zone,
            days: body.days,
            work_start: body.work_start,
            work_end: body.work_end
          }
        })
        .returning();
      if (!run) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create agent run' });

      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: 'agent_run.started',
        aggregateType: 'agent_run',
        aggregateId: run.id,
        payload: { agent_run: run, actor }
      });

      const [row] = await tx
        .insert(changesets)
        .values({
          workspaceId: actor.workspaceId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentRunId: run.id,
          idempotencyKey: body.idempotency_key,
          operations,
          computedDiff,
          riskScore: policy.riskScore,
          policyDecision: policy.decision,
          policyReason,
          status: policy.decision === 'REQUIRE_APPROVAL' ? 'requires_approval' : 'proposed'
        })
        .returning();

      if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create changeset' });

      if (policy.decision === 'REQUIRE_APPROVAL') {
        const appr = await createApprovalRowForChangeset({ tx, workspaceId: actor.workspaceId, changesetId: row.id, actor });

        await tx.insert(outboxEvents).values({
          workspaceId: actor.workspaceId,
          eventType: 'approval.created',
          aggregateType: 'approval',
          aggregateId: appr.id,
          payload: { approval_id: appr.id, changeset_id: row.id, actor }
        });

        const settings = await loadWorkspaceNotificationSettingsRow(tx, actor.workspaceId);
        if ((settings as any).approvalsEnabled) {
          const notif = await upsertNotificationByDedupeKey({
            tx,
            workspaceId: actor.workspaceId,
            type: 'approval',
            resourceType: 'approval',
            resourceId: appr.id,
            dedupeKey: `approval.created:${appr.id}`,
            payload: { approval_id: appr.id, changeset_id: row.id }
          });
          if (notif) await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
        }
      }

      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: 'changeset.proposed',
        aggregateType: 'changeset',
        aggregateId: row.id,
        payload: { changeset: row, actor }
      });

      const [updated] = await tx
        .update(agentRuns)
        .set({
          status: 'succeeded',
          finishedAt: new Date(),
          plan,
          artifacts: [
            { type: 'changeset', changeset_id: row.id },
            { type: 'plan_summary', scheduled: scheduled.length, skipped: skipped.length }
          ]
        })
        .where(and(eq(agentRuns.workspaceId, actor.workspaceId), eq(agentRuns.id, run.id)))
        .returning();

      const finalRun = updated ?? run;

      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: 'agent_run.succeeded',
        aggregateType: 'agent_run',
        aggregateId: run.id,
        payload: { agent_run: finalRun, actor, changeset_id: row.id }
      });

      return { agent_run: finalRun, changeset: row };
    });

    reply.status(201);
    return { plan, agent_run: created.agent_run, changeset: created.changeset };
  });

  // --- Planning Preferences ---
  app.get('/planning/preferences', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const q = z.object({
      user_id: z.string().uuid().optional()
    }).parse(req.query);

    const whereParts: any[] = [eq(planningPreferences.workspaceId, actor.workspaceId)];
    if (q.user_id) {
      whereParts.push(eq(planningPreferences.userId, q.user_id));
    }

    const rows = await app.db
      .select()
      .from(planningPreferences)
      .where(and(...whereParts))
      .orderBy(desc(planningPreferences.isDefault), desc(planningPreferences.createdAt));

    return { preferences: rows };
  });

  app.get('/unavailable-times', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'read');

    const rows = await app.db
      .select()
      .from(unavailableTimes)
      .where(eq(unavailableTimes.workspaceId, actor.workspaceId))
      .orderBy(desc(unavailableTimes.createdAt));

    return { unavailable_times: rows };
  });

  // --- Sync (cursor feed + batch push) ---
  // Cursor feed is a JSON alternative to SSE for offline/local-first clients.
  app.get('/sync/feed', async (req) => {
    const actor = await requireActor(app.db, req, { allowQueryToken: true });
    requireScope(actor, 'read');

    const q = SyncFeedQuery.parse(req.query);
    const types = q.types ? q.types.split(',').map((s) => s.trim()).filter(Boolean) : null;

    const whereParts: any[] = [
      eq(outboxEvents.workspaceId, actor.workspaceId),
      gt(outboxEvents.id, q.cursor)
    ];
    if (types && types.length) {
      whereParts.push(inArray(outboxEvents.eventType, types));
    }

    // Permission-filtered feed: scan forward and emit only visible events, while still advancing the cursor.
    const visible: any[] = [];
    let scanCursor = q.cursor;
    let scannedMaxId = q.cursor;
    let hasMore = false;

    for (let i = 0; i < 10 && visible.length < q.limit + 1; i++) {
      const rows = await app.db
        .select()
        .from(outboxEvents)
        .where(and(...whereParts, gt(outboxEvents.id, scanCursor)))
        .orderBy(outboxEvents.id)
        .limit(200);

      if (!rows.length) break;
      for (const r of rows) {
        scannedMaxId = r.id;
        scanCursor = r.id;
        if (await canActorSeeOutboxEvent(app.db, actor, r)) visible.push(r);
        if (visible.length >= q.limit + 1) break;
      }
      if (rows.length === 200) hasMore = true;
    }

    const page = visible.slice(0, q.limit);

    return {
      events: page.map((r) => ({
        id: r.id,
        event_type: r.eventType,
        aggregate_type: r.aggregateType,
        aggregate_id: r.aggregateId,
        payload: r.payload,
        created_at: r.createdAt
      })),
      // Advance to the highest scanned ID, even if we filtered out events, to avoid getting stuck.
      next_cursor: scannedMaxId,
      has_more: hasMore || visible.length > q.limit
    };
  });

  // Batch push is a convenience wrapper around the ChangeSet pipeline for multi-op local-first clients.
  // Each entry maps 1:1 to a ChangeSet proposal (idempotent by entry.idempotency_key).
  app.post('/sync/push', async (req) => {
    const actor = await requireActor(app.db, req);
    requireScope(actor, 'write');

    const body = SyncPushBody.parse(req.body ?? {});

    const results: Array<{
      idempotency_key: string;
      changeset?: any;
      applied?: boolean;
      error?: { code: string; message: string; status_code: number; details?: unknown };
    }> = [];

    for (const entry of body.entries) {
      try {
        // idempotency: reuse an existing changeset (even if already applied).
        const existing = await app.db
          .select()
          .from(changesets)
          .where(
            and(
              eq(changesets.workspaceId, actor.workspaceId),
              eq(changesets.actorType, actor.actorType),
              eq(changesets.actorId, actor.actorId),
              eq(changesets.idempotencyKey, entry.idempotency_key)
            )
          )
          .limit(1);

        let cs = existing[0] ?? null;

        if (!cs) {
          await authorizeOperationsForActor(app.db, actor, entry.operations);

          const computedDiff = await computeDiff({
            db: app.db,
            workspaceId: actor.workspaceId,
            operations: entry.operations
          });

          const policy = decidePolicy({ actorType: actor.actorType, actorId: actor.actorId, actorScopes: actor.scopes, actorRole: (actor as any).role ?? null, operations: entry.operations });

          if (policy.decision === 'DENY') {
            throw new ApiError({
              code: 'POLICY_DENIED',
              statusCode: 403,
              message: policy.reason,
              details: { policy }
            });
          }

          if (entry.dry_run) {
            results.push({
              idempotency_key: entry.idempotency_key,
              changeset: {
                id: 'dry_run',
                workspaceId: actor.workspaceId,
                actorType: actor.actorType,
                actorId: actor.actorId,
                agentRunId: entry.agent_run_id ?? null,
                idempotencyKey: entry.idempotency_key,
                operations: entry.operations,
                computedDiff,
                riskScore: policy.riskScore,
                policyDecision: policy.decision,
                policyReason: policy.reason,
                status: policy.decision === 'REQUIRE_APPROVAL' ? 'requires_approval' : 'proposed',
                appliedAt: null,
                createdAt: nowIso(),
                updatedAt: nowIso()
              },
              applied: false
            });
            continue;
          }

          cs = await app.db.transaction(async (tx) => {
            const [row] = await tx
              .insert(changesets)
              .values({
                workspaceId: actor.workspaceId,
                actorType: actor.actorType,
                actorId: actor.actorId,
                agentRunId: entry.agent_run_id ?? null,
                idempotencyKey: entry.idempotency_key,
                operations: entry.operations,
                computedDiff,
                riskScore: policy.riskScore,
                policyDecision: policy.decision,
                policyReason: policy.reason,
                status: policy.decision === 'REQUIRE_APPROVAL' ? 'requires_approval' : 'proposed'
              })
              .returning();

            if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create changeset' });

            if (policy.decision === 'REQUIRE_APPROVAL') {
              const appr = await createApprovalRowForChangeset({ tx, workspaceId: actor.workspaceId, changesetId: row.id, actor });

              await tx.insert(outboxEvents).values({
                workspaceId: actor.workspaceId,
                eventType: 'approval.created',
                aggregateType: 'approval',
                aggregateId: appr.id,
                payload: {
                  approval_id: appr.id,
                  changeset_id: row.id,
                  actor
                }
              });

              const settings = await loadWorkspaceNotificationSettingsRow(tx, actor.workspaceId);
              if ((settings as any).approvalsEnabled) {
                const notif = await upsertNotificationByDedupeKey({
                  tx,
                  workspaceId: actor.workspaceId,
                  type: 'approval',
                  resourceType: 'approval',
                  resourceId: appr.id,
                  dedupeKey: `approval.created:${appr.id}`,
                  payload: { approval_id: appr.id, changeset_id: row.id }
                });
                if (notif) await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
              }
            }

            await tx.insert(outboxEvents).values({
              workspaceId: actor.workspaceId,
              eventType: 'changeset.proposed',
              aggregateType: 'changeset',
              aggregateId: row.id,
              payload: {
                changeset: row,
                actor
              }
            });

            return row;
          });
        }

        let applied = false;
        if (body.auto_apply && cs && cs.status !== 'applied' && cs.policyDecision === 'ALLOW') {
          const out = await applyChangesetCore({ db: app.db, actor, requestId: req.id, changesetId: cs.id });
          cs = out.changeset;
          applied = out.applied;
        } else if (cs && cs.status === 'applied') {
          applied = true;
        }

        results.push({ idempotency_key: entry.idempotency_key, changeset: cs, applied });
      } catch (e: any) {
        if (e instanceof ApiError) {
          results.push({
            idempotency_key: entry.idempotency_key,
            error: { code: e.code, message: e.message, status_code: e.statusCode, details: e.details }
          });
          continue;
        }
        results.push({
          idempotency_key: entry.idempotency_key,
          error: { code: 'INTERNAL', message: 'Internal error', status_code: 500 }
        });
      }
    }

    // Optional safety: surface sync push failures as a notification (workspace-level, deduped hourly).
    const errorCount = results.filter((r) => Boolean(r.error)).length;
    if (errorCount > 0) {
      try {
        const settings = await loadWorkspaceNotificationSettingsRow(app.db, actor.workspaceId);
        if ((settings as any).syncFailuresEnabled) {
          const hourKey = new Date().toISOString().slice(0, 13); // YYYY-MM-DDTHH
          const dedupeKey = `sync.push.error:${actor.actorType}:${actor.actorId}:${hourKey}`;

          await app.db.transaction(async (tx: any) => {
            const notif = await upsertNotificationByDedupeKey({
              tx,
              workspaceId: actor.workspaceId,
              userId: actor.actorType === 'human' ? actor.actorId : undefined,
              type: 'sync_failure',
              resourceType: 'workspace',
              resourceId: actor.workspaceId,
              dedupeKey,
              payload: { errors: errorCount }
            });
            if (notif) await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
          });
        }
      } catch {
        // ignore
      }
    }

    return { results };
  });

  // --- Events (SSE) ---
  app.get('/events', async (req, reply) => {
    const actor = await requireActor(app.db, req, { allowQueryToken: true });
    requireScope(actor, 'read');

    const q = z
      .object({
        cursor: z.coerce.number().int().optional(),
        types: z.string().optional()
      })
      .parse(req.query);

    const lastEventIdHeader = req.headers['last-event-id'];
    const startCursor =
      q.cursor ??
      (typeof lastEventIdHeader === 'string' && lastEventIdHeader ? Number(lastEventIdHeader) : 0);

    const types = q.types ? q.types.split(',').map((s) => s.trim()).filter(Boolean) : null;

    // Manually set CORS headers for SSE (EventSource doesn't trigger Fastify CORS preflight)
    const origin = req.headers.origin;
    if (origin && (origin === 'http://localhost:5173' || origin === 'http://127.0.0.1:5173')) {
      reply.raw.setHeader('access-control-allow-origin', origin);
      reply.raw.setHeader('access-control-allow-credentials', 'true');
    }

    reply.raw.setHeader('content-type', 'text/event-stream');
    reply.raw.setHeader('cache-control', 'no-cache');
    reply.raw.setHeader('connection', 'keep-alive');

    let cursor = Number.isFinite(startCursor) ? startCursor : 0;
    let closed = false;

    req.raw.on('close', () => {
      closed = true;
    });

    const send = (id: number, eventType: string, payload: unknown) => {
      reply.raw.write(`id: ${id}\n`);
      reply.raw.write(`event: ${eventType}\n`);
      reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    // initial comment to establish stream
    reply.raw.write(`: connected\n\n`);

    while (!closed) {
      const whereParts: any[] = [
        eq(outboxEvents.workspaceId, actor.workspaceId),
        gt(outboxEvents.id, cursor)
      ];
      if (types && types.length) {
        whereParts.push(inArray(outboxEvents.eventType, types));
      }

      const rows = await app.db
        .select()
        .from(outboxEvents)
        .where(and(...whereParts))
        .orderBy(outboxEvents.id)
        .limit(100);

      for (const row of rows) {
        if (await canActorSeeOutboxEvent(app.db, actor, row)) {
          send(row.id, row.eventType, row.payload);
        }
        cursor = row.id;
      }

      // keepalive
      reply.raw.write(`: keepalive ${Date.now()}\n\n`);

      // basic backoff
      await new Promise((r) => setTimeout(r, 1000));
    }

    reply.raw.end();
  });
}

async function applyChangesetCore(opts: {
  db: any;
  actor: Actor;
  requestId: string;
  changesetId: string;
}): Promise<{ changeset: any; applied: boolean }> {
  const { db, actor, requestId, changesetId } = opts;

  const [cs] = await db
    .select()
    .from(changesets)
    .where(and(eq(changesets.workspaceId, actor.workspaceId), eq(changesets.id, changesetId)))
    .limit(1);

  if (!cs) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'ChangeSet not found' });
  if (cs.status === 'applied') return { changeset: cs, applied: true };

  if (cs.policyDecision === 'REQUIRE_APPROVAL') {
    const [appr] = await db
      .select()
      .from(approvals)
      .where(eq(approvals.changesetId, cs.id))
      .limit(1);

    if (!appr || appr.decision !== 'approved') {
      throw new ApiError({
        code: 'REQUIRES_APPROVAL',
        statusCode: 409,
        message: 'ChangeSet requires approval'
      });
    }
  }

  if (cs.policyDecision === 'DENY') {
    throw new ApiError({ code: 'POLICY_DENIED', statusCode: 403, message: cs.policyReason || 'Policy denied' });
  }

  const applied = await db.transaction(async (tx: any) => {
    // Ensure apply is idempotent under concurrency.
    await tx.execute(sql`select 1 from changesets where id = ${cs.id} for update`);

    const [locked] = await tx
      .select()
      .from(changesets)
      .where(and(eq(changesets.workspaceId, actor.workspaceId), eq(changesets.id, cs.id)))
      .limit(1);

    if (!locked) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'ChangeSet not found' });
    if (locked.status === 'applied') return locked;

    for (const op of locked.operations as Operation[]) {
      await applyOperation({ tx, actor, requestId, changesetId: locked.id, agentRunId: locked.agentRunId, op });
    }

    const [updated] = await tx
      .update(changesets)
      .set({ status: 'applied', appliedAt: new Date(), updatedAt: new Date() })
      .where(eq(changesets.id, locked.id))
      .returning();

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'changeset.applied',
      aggregateType: 'changeset',
      aggregateId: locked.id,
      payload: { changeset_id: locked.id, actor }
    });

    return updated ?? locked;
  });

  return { changeset: applied, applied: true };
}

async function applyOperation(opts: {
  tx: any;
  actor: Actor;
  requestId: string;
  changesetId: string;
  agentRunId: string | null;
  op: Operation;
}) {
  const { tx, actor, requestId, changesetId, agentRunId, op } = opts;

  if (op.type === 'list.create') {
    const [row] = await tx
      .insert(lists)
      .values({
        id: op.list.id ?? undefined,
        workspaceId: actor.workspaceId,
        name: op.list.name,
        sortOrder: op.list.sortOrder ?? 0
      })
      .returning();

    if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create list' });

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'list.created',
      resourceType: 'list',
      resourceId: row.id,
      before: null,
      after: row
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'list.created',
      aggregateType: 'list',
      aggregateId: row.id,
      payload: { list: row, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'list.reorder') {
    const [before] = await tx
      .select()
      .from(lists)
      .where(and(eq(lists.workspaceId, actor.workspaceId), eq(lists.id, op.listId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'List not found' });

    await requireListAccess(tx, actor, before.id, 'write');

    const [after] = await tx
      .update(lists)
      .set({ sortOrder: op.sortOrder, updatedAt: new Date() })
      .where(eq(lists.id, before.id))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'list.updated',
      resourceType: 'list',
      resourceId: before.id,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'list.updated',
      aggregateType: 'list',
      aggregateId: before.id,
      payload: { list: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'list.access.set') {
    // Policy: only human admin/owner can manage list sharing; enforced both here and in policy.
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can manage list sharing (MVP)' });
    }
    await requireListAdmin(tx, actor, op.listId);

    const [before] = await tx
      .select()
      .from(lists)
      .where(and(eq(lists.workspaceId, actor.workspaceId), eq(lists.id, op.listId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'List not found' });

    // Ensure admins don't lock themselves out when making a list restricted.
    if (op.access === 'restricted') {
      await tx
        .insert(listMembers)
        .values({ workspaceId: actor.workspaceId, listId: before.id, userId: actor.actorId, role: 'editor', createdAt: new Date() } as any)
        .onConflictDoUpdate({
          target: [listMembers.workspaceId, listMembers.listId, listMembers.userId],
          set: { role: 'editor' }
        });
    }

    const [after] = await tx
      .update(lists)
      .set({ access: op.access, updatedAt: new Date() })
      .where(and(eq(lists.workspaceId, actor.workspaceId), eq(lists.id, before.id)))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'list.updated',
      resourceType: 'list',
      resourceId: before.id,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'list.updated',
      aggregateType: 'list',
      aggregateId: before.id,
      payload: { list: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'list.update') {
    const [before] = await tx
      .select()
      .from(lists)
      .where(and(eq(lists.workspaceId, actor.workspaceId), eq(lists.id, op.listId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'List not found' });

    await requireListAccess(tx, actor, before.id, 'write');

    const updateData: any = { updatedAt: new Date() };
    if (op.patch.name !== undefined) updateData.name = op.patch.name;
    if (op.patch.status !== undefined) {
      updateData.status = op.patch.status;
      // Set timestamp fields based on status
      const now = new Date();
      if (op.patch.status === 'completed') updateData.completedAt = now;
      else if (op.patch.status === 'archived') updateData.archivedAt = now;
      else if (op.patch.status === 'suspended') updateData.suspendedAt = now;
    }
    if (op.patch.deferredUntil !== undefined) updateData.deferredUntil = op.patch.deferredUntil ? new Date(op.patch.deferredUntil) : null;

    const [after] = await tx
      .update(lists)
      .set(updateData)
      .where(eq(lists.id, before.id))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'list.updated',
      resourceType: 'list',
      resourceId: before.id,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'list.updated',
      aggregateType: 'list',
      aggregateId: before.id,
      payload: { list: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'list.delete') {
    const [before] = await tx
      .select()
      .from(lists)
      .where(and(eq(lists.workspaceId, actor.workspaceId), eq(lists.id, op.listId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'List not found' });

    await requireListAccess(tx, actor, before.id, 'write');

    // 将该区块下的所有任务的 listId 设为 null
    await tx
      .update(tasks)
      .set({ listId: null, updatedAt: new Date() })
      .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.listId, op.listId)));

    // 删除区块成员
    await tx
      .delete(listMembers)
      .where(and(eq(listMembers.workspaceId, actor.workspaceId), eq(listMembers.listId, op.listId)));

    // 删除区块
    await tx
      .delete(lists)
      .where(and(eq(lists.workspaceId, actor.workspaceId), eq(lists.id, op.listId)));

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'list.deleted',
      resourceType: 'list',
      resourceId: before.id,
      before,
      after: null
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'list.deleted',
      aggregateType: 'list',
      aggregateId: before.id,
      payload: { list: before, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'list.member.add' || op.type === 'list.member.update_role' || op.type === 'list.member.remove') {
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can manage list members (MVP)' });
    }
    await requireListAdmin(tx, actor, op.listId);

    const list = await getListRowOrThrow(tx, actor.workspaceId, op.listId);
    if (String(list.access ?? 'workspace') !== 'restricted') {
      throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'List is not restricted' });
    }

    const [member] = await tx
      .select()
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, actor.workspaceId), eq(workspaceMembers.userId, op.userId)))
      .limit(1);
    if (!member) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'User is not a workspace member' });

    const key = `${op.listId}:${op.userId}`;
    const [before] = await tx
      .select()
      .from(listMembers)
      .where(and(eq(listMembers.workspaceId, actor.workspaceId), eq(listMembers.listId, op.listId), eq(listMembers.userId, op.userId)))
      .limit(1);

    let after: any = null;
    let eventType: string;
    if (op.type === 'list.member.remove') {
      await tx
        .delete(listMembers)
        .where(and(eq(listMembers.workspaceId, actor.workspaceId), eq(listMembers.listId, op.listId), eq(listMembers.userId, op.userId)));
      eventType = 'list.member.removed';
      after = null;
    } else if (op.type === 'list.member.update_role') {
      const [row] = before
        ? await tx
            .update(listMembers)
            .set({ role: op.role })
            .where(and(eq(listMembers.workspaceId, actor.workspaceId), eq(listMembers.listId, op.listId), eq(listMembers.userId, op.userId)))
            .returning()
        : await tx
            .insert(listMembers)
            .values({ workspaceId: actor.workspaceId, listId: op.listId, userId: op.userId, role: op.role, createdAt: new Date() } as any)
            .returning();
      after = row ?? null;
      eventType = before ? 'list.member.updated' : 'list.member.added';
    } else {
      const [row] = await tx
        .insert(listMembers)
        .values({ workspaceId: actor.workspaceId, listId: op.listId, userId: op.userId, role: op.role, createdAt: new Date() } as any)
        .onConflictDoUpdate({
          target: [listMembers.workspaceId, listMembers.listId, listMembers.userId],
          set: { role: op.role }
        })
        .returning();
      after = row ?? null;
      eventType = before ? 'list.member.updated' : 'list.member.added';
    }

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType,
      resourceType: 'list_member',
      resourceId: op.userId,
      before: before ?? null,
      after: after ? { ...after, userId: op.userId } : null
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType,
      aggregateType: 'list_member',
      aggregateId: op.userId,
      payload: { list_id: op.listId, user_id: op.userId, role: (op as any).role ?? null, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'workspace.member.add') {
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can manage members (MVP)' });
    }
    requireWorkspaceRoleAtLeast(actor, 'boss');
    const [workspace] = await tx
      .select({ isPersonal: workspaces.isPersonal })
      .from(workspaces)
      .where(eq(workspaces.id, actor.workspaceId))
      .limit(1);
    if (workspace?.isPersonal) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Personal workspace cannot manage members' });
    }

    const email = String(op.member.email ?? '').trim().toLowerCase();
    if (!email) throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'email is required' });

    const feishuOpenId = String(op.member.feishuOpenId ?? '').trim();
    if (!feishuOpenId) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'feishuOpenId is required' });
    }

    const displayNameRaw = typeof op.member.displayName === 'string' ? op.member.displayName.trim() : '';
    const displayName = displayNameRaw || email.split('@')[0] || email;

    const desiredRole = op.member.role;
    if (desiredRole === 'boss') {
      // Promoting to boss is a high privilege action.
      requireWorkspaceRoleAtLeast(actor, 'boss');
    }

    const [u] = await tx.select().from(users).where(eq(users.email, email)).limit(1);
    let user = u ?? null;
    if (user) {
      const existingFeishuOpenId = typeof (user as any).feishuOpenId === 'string' ? (user as any).feishuOpenId.trim() : '';
      if (existingFeishuOpenId && existingFeishuOpenId !== feishuOpenId) {
        throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'User already has a different Feishu open_id' });
      }
      const userUpdates: Record<string, string> = {};
      if (!existingFeishuOpenId) {
        userUpdates.feishuOpenId = feishuOpenId;
      }
      if (Object.keys(userUpdates).length > 0) {
        [user] = await tx
          .update(users)
          .set(userUpdates)
          .where(eq(users.id, user.id))
          .returning();
      }
    } else {
      [user] = await tx
        .insert(users)
        .values({ email, displayName, feishuOpenId, createdAt: new Date() } as any)
        .returning();
    }

    if (!user) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create user' });

    const [before] = await tx
      .select()
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, actor.workspaceId), eq(workspaceMembers.userId, user.id)))
      .limit(1);

    const now = new Date();
    const memberUpsertValues: Record<string, unknown> = { role: desiredRole };
    if (displayNameRaw) {
      memberUpsertValues.displayName = displayNameRaw;
    }

    const [after] = before
      ? await tx
          .update(workspaceMembers)
          .set(memberUpsertValues)
          .where(and(eq(workspaceMembers.workspaceId, actor.workspaceId), eq(workspaceMembers.userId, user.id)))
          .returning()
      : await tx
          .insert(workspaceMembers)
          .values({ workspaceId: actor.workspaceId, userId: user.id, displayName: displayNameRaw || null, role: desiredRole, createdAt: now } as any)
          .returning();

    const finalMember = after ?? before;
    if (!finalMember) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to upsert member' });

    const eventType = before ? 'workspace.member.updated' : 'workspace.member.added';

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType,
      resourceType: 'workspace_member',
      resourceId: user.id,
      before: before ?? null,
      after: { ...finalMember, user: { id: user.id, email: user.email, displayName: user.displayName, feishuOpenId: user.feishuOpenId ?? null } }
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType,
      aggregateType: 'workspace_member',
      aggregateId: user.id,
      payload: { member: finalMember, user: { id: user.id, email: user.email, displayName: user.displayName, feishuOpenId: user.feishuOpenId ?? null }, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'workspace.member.update_role') {
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can manage members (MVP)' });
    }
    requireWorkspaceRoleAtLeast(actor, 'boss');
    const [workspace] = await tx
      .select({ isPersonal: workspaces.isPersonal })
      .from(workspaces)
      .where(eq(workspaces.id, actor.workspaceId))
      .limit(1);
    if (workspace?.isPersonal) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Personal workspace cannot manage members' });
    }

    if (op.role === 'boss') {
      requireWorkspaceRoleAtLeast(actor, 'boss');
    }

    const [user] = await tx.select().from(users).where(eq(users.id, op.userId)).limit(1);
    if (!user) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'User not found' });

    const [before] = await tx
      .select()
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, actor.workspaceId), eq(workspaceMembers.userId, op.userId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Member not found' });

    // Prevent removing the last boss by demotion.
    if (String(before.role) === 'boss' && op.role !== 'boss') {
      const bosses = await tx
        .select()
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, actor.workspaceId), eq(workspaceMembers.role, 'boss')));
      if (bosses.length <= 1) {
        throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Cannot demote the last boss' });
      }
      requireWorkspaceRoleAtLeast(actor, 'boss');
    }

    const [after] = await tx
      .update(workspaceMembers)
      .set({ role: op.role })
      .where(and(eq(workspaceMembers.workspaceId, actor.workspaceId), eq(workspaceMembers.userId, op.userId)))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'workspace.member.updated',
      resourceType: 'workspace_member',
      resourceId: op.userId,
      before,
      after: { ...(after ?? before), user: { id: user.id, email: user.email, displayName: user.displayName } }
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'workspace.member.updated',
      aggregateType: 'workspace_member',
      aggregateId: op.userId,
      payload: { member: after ?? before, user: { id: user.id, email: user.email, displayName: user.displayName }, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'workspace.member.remove') {
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can manage members (MVP)' });
    }
    requireWorkspaceRoleAtLeast(actor, 'boss');
    const [workspace] = await tx
      .select({ isPersonal: workspaces.isPersonal })
      .from(workspaces)
      .where(eq(workspaces.id, actor.workspaceId))
      .limit(1);
    if (workspace?.isPersonal) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Personal workspace cannot manage members' });
    }

    const [user] = await tx.select().from(users).where(eq(users.id, op.userId)).limit(1);
    if (!user) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'User not found' });

    const [before] = await tx
      .select()
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, actor.workspaceId), eq(workspaceMembers.userId, op.userId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Member not found' });

    // Prevent removing the last boss.
    if (String(before.role) === 'boss') {
      const bosses = await tx
        .select()
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, actor.workspaceId), eq(workspaceMembers.role, 'boss')));
      if (bosses.length <= 1) {
        throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Cannot remove the last boss' });
      }
      requireWorkspaceRoleAtLeast(actor, 'boss');
    }

    await tx
      .delete(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, actor.workspaceId), eq(workspaceMembers.userId, op.userId)));

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'workspace.member.removed',
      resourceType: 'workspace_member',
      resourceId: op.userId,
      before,
      after: null
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'workspace.member.removed',
      aggregateType: 'workspace_member',
      aggregateId: op.userId,
      payload: { user: { id: user.id, email: user.email, displayName: user.displayName }, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'task.create') {
    const v = op.task;
    await requireListExistsInWorkspace(tx, actor, v.listId ?? null);

    // Handle AI Agent assignment
    const assigneeUserId = v.assigneeUserId === 'me' ? actor.actorId : (v.assigneeUserId ?? null);
    const assigneeAgentId = v.agentAssignment?.agentId ?? null;
    const hasExplicitNotifyUser = Object.prototype.hasOwnProperty.call(v, 'notifyUserId') && v.notifyUserId !== undefined;
    const notifyUserIdRaw =
      v.notifyUserId === 'me'
        ? actor.actorId
        : (v.notifyUserId ?? (actor.actorType === 'human' ? actor.actorId : null));

    if (hasExplicitNotifyUser && notifyUserIdRaw && notifyUserIdRaw !== assigneeUserId) {
      const [notifyMember] = await tx
        .select()
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, actor.workspaceId), eq(workspaceMembers.userId, notifyUserIdRaw)))
        .limit(1);
      if (!notifyMember) {
        throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Notify user is not a workspace member' });
      }
    }

    const [row] = await tx
      .insert(tasks)
      .values({
        id: v.id ?? undefined,
        workspaceId: actor.workspaceId,
        listId: v.listId ?? null,
        assigneeUserId: assigneeAgentId ? null : assigneeUserId,
        assigneeAgentId: assigneeAgentId,
        createdBy: actor.actorType === 'human' ? actor.actorId : null,
        notifyUserId: notifyUserIdRaw,
        title: v.title,
        briefTitle: null,
        description: v.description ?? '',
        status: v.status ?? 'todo',
        priority: v.priority ?? 0,
        tags: v.tags ?? [],
        sourceType: v.sourceType ?? actor.actorType,
        sourceRef: v.sourceRef ?? null,
        rrule: v.rrule ?? null,
        rruleTzid: v.rruleTzid ?? null,
        startAt: v.startAt ? new Date(v.startAt) : null,
        dueAt: v.dueAt ? new Date(v.dueAt) : null,
        estimatedMinutes: v.estimatedMinutes ?? null,
        parentTaskId: v.parentTaskId ?? null,
        version: 0
      })
      .returning();

    // Create agent task assignment if AI agent is assigned
    if (assigneeAgentId && row) {
      await tx.insert(agentTaskAssignments).values({
        workspaceId: actor.workspaceId,
        taskId: row.id,
        agentId: assigneeAgentId,
        assignmentType: v.agentAssignment?.assignmentType ?? 'solo',
        state: 'pending'
      });
    }

    if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create task' });
    const generatedBriefTitle = await generateTaskBriefTitle(tx, actor.workspaceId, row);
    const finalRow = generatedBriefTitle
      ? ((await tx
          .update(tasks)
          .set({ briefTitle: generatedBriefTitle, updatedAt: new Date() })
          .where(eq(tasks.id, row.id))
          .returning())[0] ?? { ...row, briefTitle: generatedBriefTitle })
      : row;
    await upsertTaskEmbeddingRow({ tx, workspaceId: actor.workspaceId, task: finalRow });

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'task.created',
      resourceType: 'task',
      resourceId: finalRow.id,
      before: null,
      after: finalRow
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'task.created',
      aggregateType: 'task',
      aggregateId: finalRow.id,
      payload: { task: finalRow, changeset_id: changesetId, actor }
    });

    if (assigneeUserId) {
      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: 'task.assigned',
        aggregateType: 'task',
        aggregateId: finalRow.id,
        payload: {
          task_id: finalRow.id,
          assignee_user_id: assigneeUserId,
          task: finalRow,
          changeset_id: changesetId,
          actor
        }
      });

      const notif = await upsertNotificationByDedupeKey({
        tx,
        workspaceId: actor.workspaceId,
        userId: assigneeUserId,
        type: 'task.assigned',
        resourceType: 'task',
        resourceId: finalRow.id,
        dedupeKey: `task.assigned:${finalRow.id}:v${finalRow.version}:${assigneeUserId}:create`,
        payload: {
          task_id: finalRow.id,
          task_title: finalRow.title,
          assignee_user_id: assigneeUserId,
          assigner_user_id: actor.actorType === 'human' ? actor.actorId : null,
          source: 'task.create'
        }
      });
      if (notif) {
        await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
      }
    }

    if (notifyUserIdRaw) {
      const notif = await upsertNotificationByDedupeKey({
        tx,
        workspaceId: actor.workspaceId,
        userId: notifyUserIdRaw,
        type: 'task.notify',
        resourceType: 'task',
        resourceId: finalRow.id,
        dedupeKey: `task.notify:${finalRow.id}:v${finalRow.version}:${notifyUserIdRaw}:create`,
        payload: {
          task_id: finalRow.id,
          task_title: finalRow.title,
          notify_user_id: notifyUserIdRaw,
          actor_user_id: actor.actorType === 'human' ? actor.actorId : null,
          source: 'task.create'
        }
      });
      if (notif) {
        await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
      }
    }

    if (assigneeAgentId) {
      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: 'task.assigned',
        aggregateType: 'task',
        aggregateId: finalRow.id,
        payload: {
          task_id: finalRow.id,
          assignee_agent_id: assigneeAgentId,
          assignment_type: v.agentAssignment?.assignmentType ?? 'solo',
          task: finalRow,
          changeset_id: changesetId,
          actor
        }
      });

      const [assignedAgent] = await tx
        .select({ config: agents.config })
        .from(agents)
        .where(and(
          eq(agents.workspaceId, actor.workspaceId),
          eq(agents.id, assigneeAgentId),
          eq(agents.status, 'active')
        ))
        .limit(1);
      if (readAgentWebhookUrlFromConfig((assignedAgent as any)?.config)) {
        await notifyTaskAssigned({
          db: tx,
          agentId: assigneeAgentId,
          taskId: finalRow.id,
          task: {
            title: finalRow.title,
            description: finalRow.description,
            priority: typeof finalRow.priority === 'number' ? finalRow.priority : 0,
            dueAt: finalRow.dueAt ? finalRow.dueAt.toISOString() : null,
            status: finalRow.status
          },
          assignmentType: v.agentAssignment?.assignmentType ?? 'solo'
        });
      }
    }

    return;
  }

  if (op.type === 'task.update') {
    const [before] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.id, op.taskId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Task not found' });
    if (before.deletedAt) throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Task is deleted' });

    const patchKind = taskUpdateAccessKind(op.patch as Record<string, unknown>);
    const isCreatorWrite =
      patchKind === 'write' &&
      actor.actorType === 'human' &&
      String((before as any).createdBy ?? '') === String(actor.actorId ?? '') &&
      !Object.prototype.hasOwnProperty.call(op.patch as any, 'listId');
    if (!isCreatorWrite) {
      await requireListAccess(tx, actor, (before as any).listId ?? null, patchKind);
    }

    if (typeof op.expectedVersion === 'number' && before.version !== op.expectedVersion) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Version conflict',
        details: { expected: op.expectedVersion, actual: before.version }
      });
    }

    const patch: any = { ...op.patch };
    if (Object.prototype.hasOwnProperty.call(op.patch as any, 'listId')) {
      await requireListAccess(tx, actor, (op.patch as any).listId ?? null, 'write');
    }
    if (Object.prototype.hasOwnProperty.call(op.patch as any, 'assigneeAgentId')) {
      const nextAgentId = (op.patch as any).assigneeAgentId;
      patch.assigneeAgentId = nextAgentId;
      if (nextAgentId) patch.assigneeUserId = null;
    }
    if (Object.prototype.hasOwnProperty.call(op.patch as any, 'notifyUserId')) {
      const nextNotifyUserIdRaw = (op.patch as any).notifyUserId;
      const nextNotifyUserId = nextNotifyUserIdRaw === 'me' ? actor.actorId : nextNotifyUserIdRaw;
      patch.notifyUserId = nextNotifyUserId;
      if (nextNotifyUserId) {
        const [notifyMember] = await tx
          .select()
          .from(workspaceMembers)
          .where(and(eq(workspaceMembers.workspaceId, actor.workspaceId), eq(workspaceMembers.userId, nextNotifyUserId)))
          .limit(1);
        if (!notifyMember) {
          throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Notify user is not a workspace member' });
        }
      }
    }
    const dueTouched = Object.prototype.hasOwnProperty.call(op.patch as any, 'dueAt');
    if ('startAt' in patch) patch.startAt = patch.startAt ? new Date(patch.startAt) : null;
    if ('dueAt' in patch) patch.dueAt = patch.dueAt ? new Date(patch.dueAt) : null;

    const [after] = await tx
      .update(tasks)
      .set({ ...patch, version: before.version + 1, updatedAt: new Date() })
      .where(eq(tasks.id, before.id))
      .returning();

    const shouldRefreshBrief = Boolean(after && (
      Object.prototype.hasOwnProperty.call(op.patch as any, 'title') ||
      Object.prototype.hasOwnProperty.call(op.patch as any, 'description') ||
      !after.briefTitle
    ));
    const regeneratedBriefTitle = shouldRefreshBrief ? await generateTaskBriefTitle(tx, actor.workspaceId, after) : after?.briefTitle ?? null;
    const finalAfter = regeneratedBriefTitle && after && regeneratedBriefTitle !== after.briefTitle
      ? ((await tx
          .update(tasks)
          .set({ briefTitle: regeneratedBriefTitle, updatedAt: new Date() })
          .where(eq(tasks.id, after.id))
          .returning())[0] ?? { ...after, briefTitle: regeneratedBriefTitle })
      : after;

    if (finalAfter) await upsertTaskEmbeddingRow({ tx, workspaceId: actor.workspaceId, task: finalAfter });

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'task.updated',
      resourceType: 'task',
      resourceId: before.id,
      before,
      after: finalAfter
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'task.updated',
      aggregateType: 'task',
      aggregateId: before.id,
      payload: { task: finalAfter, changeset_id: changesetId, actor }
    });

    if (finalAfter && Object.prototype.hasOwnProperty.call(op.patch as any, 'notifyUserId')) {
      const previousNotifyUserId = before.notifyUserId ?? null;
      const nextNotifyUserId = finalAfter.notifyUserId ?? null;
      if (nextNotifyUserId && nextNotifyUserId !== previousNotifyUserId && nextNotifyUserId !== finalAfter.assigneeUserId) {
        const notif = await upsertNotificationByDedupeKey({
          tx,
          workspaceId: actor.workspaceId,
          userId: nextNotifyUserId,
          type: 'task.notify',
          resourceType: 'task',
          resourceId: finalAfter.id,
          dedupeKey: `task.notify:${finalAfter.id}:v${finalAfter.version}:${nextNotifyUserId}:update`,
          payload: {
            task_id: finalAfter.id,
            task_title: finalAfter.title,
            notify_user_id: nextNotifyUserId,
            actor_user_id: actor.actorType === 'human' ? actor.actorId : null,
            source: 'task.update'
          }
        });
        if (notif) {
          await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
        }
      }
    }

    if (Object.prototype.hasOwnProperty.call(op.patch as any, 'assigneeAgentId')) {
      const assigneeAgentId = (op.patch as any).assigneeAgentId as string | null | undefined;
      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: assigneeAgentId ? 'task.assigned' : 'task.unassigned',
        aggregateType: 'task',
        aggregateId: before.id,
        payload: {
          task_id: before.id,
          assignee_agent_id: assigneeAgentId ?? null,
          task: finalAfter,
          changeset_id: changesetId,
          actor
        }
      });

      const previousAgentId = before.assigneeAgentId ?? null;
      const nextAgentId = finalAfter?.assigneeAgentId ?? null;
      if (previousAgentId !== nextAgentId) {
        if (previousAgentId) {
          await tx
            .delete(agentTaskAssignments)
            .where(and(
              eq(agentTaskAssignments.workspaceId, actor.workspaceId),
              eq(agentTaskAssignments.taskId, before.id),
              eq(agentTaskAssignments.agentId, previousAgentId)
            ));

          await notifyTaskUnassigned({
            db: tx,
            agentId: previousAgentId,
            taskId: before.id,
            reason: nextAgentId ? 'reassigned' : 'unassigned',
            nextAssigneeAgentId: nextAgentId
          });
        }

        if (nextAgentId && finalAfter) {
          await tx
            .insert(agentTaskAssignments)
            .values({
              workspaceId: actor.workspaceId,
              agentId: nextAgentId,
              taskId: finalAfter.id,
              assignmentType: 'solo',
              state: 'pending'
            })
            .onConflictDoUpdate({
              target: [agentTaskAssignments.workspaceId, agentTaskAssignments.agentId, agentTaskAssignments.taskId],
              set: {
                assignmentType: 'solo',
                state: 'pending',
                humanUserId: null,
                updatedAt: new Date()
              }
            });

          await notifyTaskAssigned({
            db: tx,
            agentId: nextAgentId,
            taskId: finalAfter.id,
            task: {
              title: finalAfter.title,
              description: finalAfter.description,
              priority: typeof finalAfter.priority === 'number' ? finalAfter.priority : 0,
              dueAt: finalAfter.dueAt ? finalAfter.dueAt.toISOString() : null,
              status: finalAfter.status
            },
            assignmentType: 'solo'
          });
        }
      }
    }

    // Dependency un/block notifications (derived): when a blocker task changes status, dependents may unblock.
    const statusTouched = Object.prototype.hasOwnProperty.call(op.patch as any, 'status');
    if (statusTouched && String(before.status) !== String(finalAfter?.status)) {
      const deps = await tx
        .select({ blockedTaskId: taskDependencies.blockedTaskId })
        .from(taskDependencies)
        .where(and(eq(taskDependencies.workspaceId, actor.workspaceId), eq(taskDependencies.blockerTaskId, before.id)));

      const dependentIds = Array.from(new Set((deps ?? []).map((d: any) => String(d.blockedTaskId)).filter(Boolean))) as string[];
      for (const depId of dependentIds) {
        const allDeps = await tx
          .select({ blockerTaskId: taskDependencies.blockerTaskId })
          .from(taskDependencies)
          .where(and(eq(taskDependencies.workspaceId, actor.workspaceId), eq(taskDependencies.blockedTaskId, depId)));
        const blockerIds = Array.from(new Set((allDeps ?? []).map((d: any) => String(d.blockerTaskId)).filter(Boolean))) as string[];
        if (!blockerIds.length) continue;

        const blockers = await tx
          .select({ id: tasks.id, status: tasks.status })
          .from(tasks)
          .where(and(eq(tasks.workspaceId, actor.workspaceId), inArray(tasks.id, blockerIds)));

        const isBlockedWith = (overrideStatus: string) =>
          blockers.some((b: any) => {
            const st = b.id === before.id ? overrideStatus : String(b.status);
            return st !== 'done' && st !== 'canceled';
          });

        const wasBlocked = isBlockedWith(String(before.status));
        const nowBlocked = isBlockedWith(String(finalAfter?.status ?? before.status));
        if (wasBlocked === nowBlocked) continue;

        await tx.insert(outboxEvents).values({
          workspaceId: actor.workspaceId,
          eventType: nowBlocked ? 'task.blocked' : 'task.unblocked',
          aggregateType: 'task',
          aggregateId: depId,
          payload: { task_id: depId, changeset_id: changesetId, actor }
        });
      }
    }

    // Relative-due reminders should follow dueAt changes (TickTick semantics).
    if (dueTouched) {
      const beforeDueMs = before.dueAt ? new Date(before.dueAt as any).getTime() : null;
      const afterDueMs = finalAfter?.dueAt ? new Date(finalAfter.dueAt as any).getTime() : null;
      const changed = beforeDueMs !== afterDueMs;

      if (changed) {
        const rel = await tx
          .select()
          .from(reminders)
          .where(
            and(
              eq(reminders.workspaceId, actor.workspaceId),
              eq(reminders.taskId, before.id),
              eq(reminders.kind, 'relative_due'),
              eq(reminders.status, 'scheduled')
            )
          )
          .limit(200);

        for (const r of rel as any[]) {
          const rBefore = r;
          const now = new Date();

          // If the task no longer has a dueAt, relative reminders can't be computed; cancel them.
          if (!finalAfter?.dueAt) {
            const [rAfter] = await tx
              .update(reminders)
              .set({ status: 'canceled', updatedAt: now })
              .where(and(eq(reminders.workspaceId, actor.workspaceId), eq(reminders.id, r.id)))
              .returning();

            await tx.insert(auditEvents).values({
              workspaceId: actor.workspaceId,
              actorType: actor.actorType,
              actorId: actor.actorId,
              requestId,
              changesetId,
              agentRunId,
              eventType: 'reminder.updated',
              resourceType: 'reminder',
              resourceId: r.id,
              before: rBefore,
              after: rAfter
            });

            await tx.insert(outboxEvents).values({
              workspaceId: actor.workspaceId,
              eventType: 'reminder.updated',
              aggregateType: 'reminder',
              aggregateId: r.id,
              payload: { reminder: rAfter, task_id: before.id, changeset_id: changesetId, actor, reason: 'due_cleared' }
            });

            continue;
          }

          const off = typeof r.offsetMinutes === 'number' ? r.offsetMinutes : 0;
          const newRemindAt = new Date(new Date(finalAfter.dueAt as any).getTime() - off * 60 * 1000);
          const tzid = r.tzid ?? null;
          const newKey = `reminder:${before.id}:relative_due:${newRemindAt.toISOString()}:${off}:${tzid ?? ''}`;

          // Avoid unique violation by checking first.
          const collision = (
            await tx
              .select()
              .from(reminders)
              .where(
                and(
                  eq(reminders.workspaceId, actor.workspaceId),
                  eq(reminders.dedupeKey, newKey),
                  sql`${reminders.id} <> ${r.id}`
                )
              )
              .limit(1)
          )[0];

          const [rAfter] = collision
            ? await tx
                .update(reminders)
                .set({ status: 'canceled', updatedAt: now })
                .where(and(eq(reminders.workspaceId, actor.workspaceId), eq(reminders.id, r.id)))
                .returning()
            : await tx
                .update(reminders)
                .set({
                  remindAt: newRemindAt,
                  nextAttemptAt: newRemindAt,
                  dedupeKey: newKey,
                  updatedAt: now
                })
                .where(and(eq(reminders.workspaceId, actor.workspaceId), eq(reminders.id, r.id)))
                .returning();

          await tx.insert(auditEvents).values({
            workspaceId: actor.workspaceId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            requestId,
            changesetId,
            agentRunId,
            eventType: 'reminder.updated',
            resourceType: 'reminder',
            resourceId: r.id,
            before: rBefore,
            after: rAfter
          });

          await tx.insert(outboxEvents).values({
            workspaceId: actor.workspaceId,
            eventType: 'reminder.updated',
            aggregateType: 'reminder',
            aggregateId: r.id,
            payload: {
              reminder: rAfter,
              task_id: before.id,
              changeset_id: changesetId,
              actor,
              reason: collision ? 'dedupe_collision' : 'due_changed'
            }
          });
        }
      }
    }

    return;
  }

  if (op.type === 'task.assign') {
    const [before] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.id, op.taskId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Task not found' });
    if (before.deletedAt) throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Task is deleted' });

    await requireListAccess(tx, actor, (before as any).listId ?? null, 'write');

    if (typeof op.expectedVersion === 'number' && before.version !== op.expectedVersion) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Version conflict',
        details: { expected: op.expectedVersion, actual: before.version }
      });
    }

    if (op.userId) {
      const [m] = await tx
        .select()
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, actor.workspaceId), eq(workspaceMembers.userId, op.userId)))
        .limit(1);
      if (!m) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Assignee is not a workspace member' });
    }

    const previousAgentId = before.assigneeAgentId ?? null;
    const [after] = await tx
      .update(tasks)
      .set({
        assigneeUserId: op.userId,
        assigneeAgentId: op.userId ? null : before.assigneeAgentId,
        version: before.version + 1,
        updatedAt: new Date()
      })
      .where(eq(tasks.id, before.id))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'task.updated',
      resourceType: 'task',
      resourceId: before.id,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: op.userId ? 'task.assigned' : 'task.unassigned',
      aggregateType: 'task',
      aggregateId: before.id,
      payload: { task_id: before.id, assignee_user_id: op.userId, changeset_id: changesetId, actor }
    });

    if (op.userId) {
      const notif = await upsertNotificationByDedupeKey({
        tx,
        workspaceId: actor.workspaceId,
        userId: op.userId,
        type: 'task.assigned',
        resourceType: 'task',
        resourceId: before.id,
        dedupeKey: `task.assigned:${before.id}:v${after.version}:${op.userId}`,
        payload: {
          task_id: before.id,
          task_title: after.title,
          assignee_user_id: op.userId,
          assigner_user_id: actor.actorType === 'human' ? actor.actorId : null
        }
      });
      if (notif) {
        await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
      }
    }

    if (previousAgentId && op.userId) {
      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: 'task.unassigned',
        aggregateType: 'task',
        aggregateId: before.id,
        payload: {
          task_id: before.id,
          assignee_agent_id: null,
          task: after,
          changeset_id: changesetId,
          actor
        }
      });

      await notifyTaskUnassigned({
        db: tx,
        agentId: previousAgentId,
        taskId: before.id,
        reason: 'assigned_to_human',
        nextAssigneeAgentId: null
      });
    }

    return;
  }

  if (op.type === 'task.watcher.add' || op.type === 'task.watcher.remove') {
    const task = await requireTaskAccess(tx, actor, op.taskId, 'write');

    const [m] = await tx
      .select()
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, actor.workspaceId), eq(workspaceMembers.userId, op.userId)))
      .limit(1);
    if (!m) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Watcher is not a workspace member' });

    const key = `${op.taskId}:${op.userId}`;
    const [before] = await tx
      .select()
      .from(taskWatchers)
      .where(and(eq(taskWatchers.workspaceId, actor.workspaceId), eq(taskWatchers.taskId, op.taskId), eq(taskWatchers.userId, op.userId)))
      .limit(1);

    let after: any = null;
    let eventType: string;
    if (op.type === 'task.watcher.add') {
      const [row] = await tx
        .insert(taskWatchers)
        .values({ workspaceId: actor.workspaceId, taskId: op.taskId, userId: op.userId, createdAt: new Date() } as any)
        .onConflictDoNothing()
        .returning();
      after = row ?? before ?? { workspaceId: actor.workspaceId, taskId: op.taskId, userId: op.userId };
      eventType = before ? 'task.watcher.updated' : 'task.watcher.added';
    } else {
      await tx
        .delete(taskWatchers)
        .where(and(eq(taskWatchers.workspaceId, actor.workspaceId), eq(taskWatchers.taskId, op.taskId), eq(taskWatchers.userId, op.userId)));
      after = null;
      eventType = 'task.watcher.removed';
    }

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType,
      resourceType: 'task_watcher',
      resourceId: task.id,
      before: before ?? null,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType,
      aggregateType: 'task_watcher',
      aggregateId: task.id,
      payload: { task_id: task.id, user_id: op.userId, changeset_id: changesetId, actor }
    });

    if (op.type === 'task.watcher.add' && !before) {
      const notif = await upsertNotificationByDedupeKey({
        tx,
        workspaceId: actor.workspaceId,
        userId: op.userId,
        type: 'task.watcher.added',
        resourceType: 'task',
        resourceId: task.id,
        dedupeKey: `task.watcher.added:${task.id}:${op.userId}`,
        payload: {
          task_id: task.id,
          task_title: (task as any).title,
          watcher_user_id: op.userId,
          actor_user_id: actor.actorType === 'human' ? actor.actorId : null,
          source: 'task.watcher.add'
        }
      });
      if (notif) {
        await emitNotificationCreatedOutbox({ tx, workspaceId: actor.workspaceId, notification: notif, actor });
      }
    }

    return;
  }

  if (op.type === 'task.comment.add') {
    const task = await requireTaskAccess(tx, actor, op.taskId, 'write');

    const [row] = await tx
      .insert(taskComments)
      .values({
        workspaceId: actor.workspaceId,
        taskId: task.id,
        authorActorType: actor.actorType,
        authorActorId: actor.actorId,
        body: op.body,
        createdAt: new Date()
      } as any)
      .returning();

    if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create comment' });

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'task.comment.added',
      resourceType: 'task_comment',
      resourceId: row.id,
      before: null,
      after: row
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'task.comment.added',
      aggregateType: 'task_comment',
      aggregateId: row.id,
      payload: { comment: row, task_id: task.id, changeset_id: changesetId, actor }
    });

    // Parse @mentions and notify mentioned users
    const mentionPattern = /@([a-zA-Z0-9_\-.\u4e00-\u9fff]+)/g;
    const mentions = new Set<string>();
    let match;
    while ((match = mentionPattern.exec(op.body)) !== null) {
      mentions.add(match[1]);
    }

    if (mentions.size > 0) {
      // Look up mentioned users by email or display name
      const mentionList = Array.from(mentions);
      const mentionedUsers = await tx
        .select({ id: users.id })
        .from(users)
        .innerJoin(workspaceMembers, and(eq(workspaceMembers.userId, users.id), eq(workspaceMembers.workspaceId, actor.workspaceId)))
        .where(
          or(
            ...mentionList.map((m) =>
              or(
                ilike(users.email, m),
                ilike(users.email, `${m}@%`)
              )
            )
          )
        );

      for (const mentionedUser of mentionedUsers) {
        // Don't notify if user mentions themselves
        if (actor.actorType === 'human' && mentionedUser.id === actor.actorId) continue;

        // Create mention record
        await tx
          .insert(commentMentions)
          .values({
            workspaceId: actor.workspaceId,
            commentId: row.id,
            taskId: task.id,
            mentionedUserId: mentionedUser.id,
            notifiedAt: new Date()
          })
          .onConflictDoNothing();

        // Create notification for mentioned user
        const notifSettings = await loadWorkspaceNotificationSettingsRow(tx, actor.workspaceId);
        if ((notifSettings as any).approvalsEnabled) {
          const notif = await upsertNotificationByDedupeKey({
            tx,
            workspaceId: actor.workspaceId,
            userId: mentionedUser.id,
            type: 'comment_mention',
            resourceType: 'task_comment',
            resourceId: row.id,
            dedupeKey: `comment.mention:${row.id}:${mentionedUser.id}`,
            payload: {
              comment_id: row.id,
              task_id: task.id,
              task_title: (task as any).title,
              mentioned_by: actor.actorId,
              comment_preview: op.body.slice(0, 200)
            }
          });
          if (notif) {
            await tx.insert(outboxEvents).values({
              workspaceId: actor.workspaceId,
              eventType: 'comment.mention',
              aggregateType: 'notification',
              aggregateId: notif.id,
              payload: { notification_id: notif.id, comment_id: row.id, task_id: task.id, user_id: mentionedUser.id }
            });
          }
        }
      }
    }

    return;
  }

  if (op.type === 'task.comment.remove') {
    const [before] = await tx
      .select()
      .from(taskComments)
      .where(and(eq(taskComments.workspaceId, actor.workspaceId), eq(taskComments.id, op.commentId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Comment not found' });
    if ((before as any).deletedAt) throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Comment already deleted' });

    await requireTaskAccess(tx, actor, (before as any).taskId, 'write');

    const isAuthor = String((before as any).authorActorType) === actor.actorType && String((before as any).authorActorId) === actor.actorId;
    if (!isAuthor && !actorIsAdminOrOwner(actor)) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only author or admin can delete comments' });
    }

    const [after] = await tx
      .update(taskComments)
      .set({ deletedAt: new Date() })
      .where(and(eq(taskComments.workspaceId, actor.workspaceId), eq(taskComments.id, op.commentId)))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'task.comment.removed',
      resourceType: 'task_comment',
      resourceId: before.id,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'task.comment.removed',
      aggregateType: 'task_comment',
      aggregateId: before.id,
      payload: { comment_id: before.id, task_id: (before as any).taskId, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'task.dependency.add' || op.type === 'task.dependency.remove') {
    const blocker = await requireTaskAccess(tx, actor, op.blockerTaskId, 'write');
    const blocked = await requireTaskAccess(tx, actor, op.blockedTaskId, 'write');
    if (blocker.id === blocked.id) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Self-dependency is not allowed' });
    }

    const key = `${blocker.id}:${blocked.id}`;

    async function isTaskBlocked(taskId: string) {
      const deps = await tx
        .select({ blockerTaskId: taskDependencies.blockerTaskId })
        .from(taskDependencies)
        .where(and(eq(taskDependencies.workspaceId, actor.workspaceId), eq(taskDependencies.blockedTaskId, taskId)));
      if (!deps.length) return false;
      const ids = Array.from(new Set(deps.map((d: any) => String(d.blockerTaskId)).filter(Boolean))) as string[];
      if (!ids.length) return false;
      const blockers = await tx
        .select({ id: tasks.id, status: tasks.status })
        .from(tasks)
        .where(and(eq(tasks.workspaceId, actor.workspaceId), inArray(tasks.id, ids)));
      return blockers.some((b: any) => b.status !== 'done' && b.status !== 'canceled');
    }

    const beforeBlocked = await isTaskBlocked(blocked.id);

    const [before] = await tx
      .select()
      .from(taskDependencies)
      .where(
        and(
          eq(taskDependencies.workspaceId, actor.workspaceId),
          eq(taskDependencies.blockerTaskId, blocker.id),
          eq(taskDependencies.blockedTaskId, blocked.id)
        )
      )
      .limit(1);

    if (op.type === 'task.dependency.add') {
      // Cycle detection: adding blocker -> blocked must not create a path blocked -> blocker.
      const deps = await tx
        .select({ a: taskDependencies.blockerTaskId, b: taskDependencies.blockedTaskId })
        .from(taskDependencies)
        .where(eq(taskDependencies.workspaceId, actor.workspaceId));

      const adj = new Map<string, Set<string>>();
      const addEdge = (a: string, b: string) => {
        const s = adj.get(a) ?? new Set<string>();
        s.add(b);
        adj.set(a, s);
      };
      for (const d of deps as any[]) addEdge(String(d.a), String(d.b));
      addEdge(blocker.id, blocked.id);

      const seen = new Set<string>();
      const stack: string[] = [blocked.id];
      while (stack.length) {
        const cur = stack.pop()!;
        if (cur === blocker.id) {
          throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Dependency cycle detected' });
        }
        if (seen.has(cur)) continue;
        seen.add(cur);
        for (const nxt of adj.get(cur) ?? []) stack.push(nxt);
      }

      await tx
        .insert(taskDependencies)
        .values({ workspaceId: actor.workspaceId, blockerTaskId: blocker.id, blockedTaskId: blocked.id, createdAt: new Date() } as any)
        .onConflictDoNothing();
    } else {
      await tx
        .delete(taskDependencies)
        .where(
          and(
            eq(taskDependencies.workspaceId, actor.workspaceId),
            eq(taskDependencies.blockerTaskId, blocker.id),
            eq(taskDependencies.blockedTaskId, blocked.id)
          )
        );
    }

    const [after] = await tx
      .select()
      .from(taskDependencies)
      .where(
        and(
          eq(taskDependencies.workspaceId, actor.workspaceId),
          eq(taskDependencies.blockerTaskId, blocker.id),
          eq(taskDependencies.blockedTaskId, blocked.id)
        )
      )
      .limit(1);

    const afterBlocked = await isTaskBlocked(blocked.id);

    const eventType = op.type === 'task.dependency.add' ? 'task.dependency.added' : 'task.dependency.removed';

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType,
      resourceType: 'task_dependency',
      resourceId: blocked.id,
      before: before ?? null,
      after: op.type === 'task.dependency.add' ? after ?? { workspaceId: actor.workspaceId, blockerTaskId: blocker.id, blockedTaskId: blocked.id } : null
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType,
      aggregateType: 'task_dependency',
      aggregateId: blocked.id,
      payload: { blocker_task_id: blocker.id, blocked_task_id: blocked.id, changeset_id: changesetId, actor }
    });

    if (beforeBlocked !== afterBlocked) {
      const bt = afterBlocked ? 'task.blocked' : 'task.unblocked';
      await tx.insert(outboxEvents).values({
        workspaceId: actor.workspaceId,
        eventType: bt,
        aggregateType: 'task',
        aggregateId: blocked.id,
        payload: { task_id: blocked.id, changeset_id: changesetId, actor }
      });
    }

    return;
  }

  if (op.type === 'task.recurrence.modify_future') {
    const [before] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.id, op.taskId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Task not found' });
    if (before.deletedAt) throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Task is deleted' });
    await requireListAccess(tx, actor, (before as any).listId ?? null, 'write');
    if (!before.rrule || !before.dueAt) {
      throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Task is not a recurring task (rrule + dueAt required)' });
    }

    if (typeof op.expectedVersion === 'number' && before.version !== op.expectedVersion) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Version conflict',
        details: { expected: op.expectedVersion, actual: before.version }
      });
    }

    const fromOcc = new Date(op.fromOccurrenceAt);
    if (Number.isNaN(fromOcc.getTime())) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid fromOccurrenceAt' });
    }

    const untilIso = new Date(fromOcc.getTime() - 1).toISOString();
    const oldRrule = setRRuleUntil(before.rrule, untilIso);

    const [afterOld] = await tx
      .update(tasks)
      .set({ rrule: oldRrule, version: before.version + 1, updatedAt: new Date() })
      .where(eq(tasks.id, before.id))
      .returning();

    const patch: any = { ...op.patch };
    if ('startAt' in patch) patch.startAt = patch.startAt ? new Date(patch.startAt) : null;
    if ('dueAt' in patch) patch.dueAt = patch.dueAt ? new Date(patch.dueAt) : null;

    const futureRrule = patch.rrule != null ? patch.rrule : stripRRuleUntilAndCount(before.rrule);
    const futureRruleTzid = 'rruleTzid' in patch ? patch.rruleTzid : before.rruleTzid;

    // Anchor the new recurring task at the first "future" occurrence unless explicitly overridden.
    const futureDueAt: Date = patch.dueAt ?? fromOcc;

    // Create the new "future" task inheriting base fields, then applying patch.
    const [newTask] = await tx
      .insert(tasks)
      .values({
        workspaceId: actor.workspaceId,
        listId: 'listId' in patch ? patch.listId : before.listId,
        createdBy: before.createdBy ?? (actor.actorType === 'human' ? actor.actorId : null),
        title: patch.title ?? before.title,
        description: patch.description ?? before.description,
        status: 'todo',
        priority: patch.priority ?? before.priority,
        tags: patch.tags ?? before.tags,
        sourceType: before.sourceType ?? actor.actorType,
        sourceRef: `recurrence.split_from:${before.id}`,
        rrule: futureRrule,
        rruleTzid: futureRruleTzid ?? null,
        startAt: 'startAt' in patch ? patch.startAt : before.startAt,
        dueAt: futureDueAt,
        estimatedMinutes: 'estimatedMinutes' in patch ? patch.estimatedMinutes : before.estimatedMinutes,
        parentTaskId: 'parentTaskId' in patch ? patch.parentTaskId : before.parentTaskId,
        version: 0
      })
      .returning();

    if (!newTask) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create future task' });

    await tx.insert(auditEvents).values([
      {
        workspaceId: actor.workspaceId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        requestId,
        changesetId,
        agentRunId,
        eventType: 'task.updated',
        resourceType: 'task',
        resourceId: before.id,
        before,
        after: afterOld
      },
      {
        workspaceId: actor.workspaceId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        requestId,
        changesetId,
        agentRunId,
        eventType: 'task.created',
        resourceType: 'task',
        resourceId: newTask.id,
        before: null,
        after: newTask
      }
    ]);

    await tx.insert(outboxEvents).values([
      {
        workspaceId: actor.workspaceId,
        eventType: 'task.updated',
        aggregateType: 'task',
        aggregateId: before.id,
        payload: { task: afterOld, changeset_id: changesetId, actor, recurrence_split: { until: untilIso } }
      },
      {
        workspaceId: actor.workspaceId,
        eventType: 'task.created',
        aggregateType: 'task',
        aggregateId: newTask.id,
        payload: { task: newTask, changeset_id: changesetId, actor, recurrence_split: { from_task_id: before.id, from_occurrence_at: fromOcc.toISOString() } }
      }
    ]);

    return;
  }

  if (op.type === 'task.instance.set_status') {
    const [beforeTask] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.id, op.taskId)))
      .limit(1);
    if (!beforeTask) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Task not found' });
    if (beforeTask.deletedAt) throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Task is deleted' });
    await requireListAccess(tx, actor, (beforeTask as any).listId ?? null, 'write');

    const occ = new Date(op.occurrenceAt);

    const [existing] = await tx
      .select()
      .from(taskInstanceOverrides)
      .where(
        and(
          eq(taskInstanceOverrides.workspaceId, actor.workspaceId),
          eq(taskInstanceOverrides.taskId, beforeTask.id),
          eq(taskInstanceOverrides.occurrenceAt, occ)
        )
      )
      .limit(1);

    const before = existing ?? null;

    const [after] = existing
      ? await tx
          .update(taskInstanceOverrides)
          .set({ status: op.status, updatedAt: new Date() })
          .where(eq(taskInstanceOverrides.id, existing.id))
          .returning()
      : await tx
          .insert(taskInstanceOverrides)
          .values({
            workspaceId: actor.workspaceId,
            taskId: beforeTask.id,
            occurrenceAt: occ,
            status: op.status
          })
          .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'task.instance.updated',
      resourceType: 'task',
      resourceId: beforeTask.id,
      before,
      after: { ...after, taskId: beforeTask.id }
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'task.instance.updated',
      aggregateType: 'task',
      aggregateId: beforeTask.id,
      payload: { task_id: beforeTask.id, occurrence_at: occ.toISOString(), status: op.status, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'task.instance.override') {
    const [beforeTask] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.id, op.taskId)))
      .limit(1);
    if (!beforeTask) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Task not found' });
    if (beforeTask.deletedAt) throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Task is deleted' });
    await requireListAccess(tx, actor, (beforeTask as any).listId ?? null, 'write');

    const occ = new Date(op.occurrenceAt);

    const [existing] = await tx
      .select()
      .from(taskInstanceOverrides)
      .where(
        and(
          eq(taskInstanceOverrides.workspaceId, actor.workspaceId),
          eq(taskInstanceOverrides.taskId, beforeTask.id),
          eq(taskInstanceOverrides.occurrenceAt, occ)
        )
      )
      .limit(1);

    const before = existing ?? null;

    const patch: any = { ...op.patch };
    const titleOverride = typeof patch.title === 'string' ? patch.title : undefined;
    const descriptionOverride = typeof patch.description === 'string' ? patch.description : undefined;

    const [after] = existing
      ? await tx
          .update(taskInstanceOverrides)
          .set({
            titleOverride: titleOverride ?? existing.titleOverride,
            descriptionOverride: descriptionOverride ?? existing.descriptionOverride,
            updatedAt: new Date()
          })
          .where(eq(taskInstanceOverrides.id, existing.id))
          .returning()
      : await tx
          .insert(taskInstanceOverrides)
          .values({
            workspaceId: actor.workspaceId,
            taskId: beforeTask.id,
            occurrenceAt: occ,
            status: 'todo',
            titleOverride: titleOverride ?? null,
            descriptionOverride: descriptionOverride ?? null
          })
          .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'task.instance.updated',
      resourceType: 'task',
      resourceId: beforeTask.id,
      before,
      after: { ...after, taskId: beforeTask.id }
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'task.instance.updated',
      aggregateType: 'task',
      aggregateId: beforeTask.id,
      payload: { task_id: beforeTask.id, occurrence_at: occ.toISOString(), patch: op.patch, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'timeblock.create') {
    const v = op.timeblock;
    const startAt = new Date(v.startAt);
    const endAt = new Date(v.endAt);
    if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime()) || endAt.getTime() <= startAt.getTime()) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid startAt/endAt' });
    }

    if (v.taskId) await requireTaskAccess(tx, actor, v.taskId, 'read');

    const [row] = await tx
      .insert(timeBlocks)
      .values({
        id: v.id ?? undefined,
        workspaceId: actor.workspaceId,
        taskId: v.taskId ?? null,
        title: v.title ?? '',
        startAt,
        endAt,
        version: 0
      })
      .returning();

    if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create timeblock' });

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'timeblock.created',
      resourceType: 'time_block',
      resourceId: row.id,
      before: null,
      after: row
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'timeblock.created',
      aggregateType: 'time_block',
      aggregateId: row.id,
      payload: { time_block: row, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'timeblock.update') {
    const [before] = await tx
      .select()
      .from(timeBlocks)
      .where(and(eq(timeBlocks.workspaceId, actor.workspaceId), eq(timeBlocks.id, op.timeblockId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'TimeBlock not found' });

    if ((before as any).taskId) await requireTaskAccess(tx, actor, (before as any).taskId, 'read');

    if (typeof op.expectedVersion === 'number' && before.version !== op.expectedVersion) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Version conflict',
        details: { expected: op.expectedVersion, actual: before.version }
      });
    }

    const patch: any = { ...op.patch };
    if (Object.prototype.hasOwnProperty.call(op.patch as any, 'taskId') && (op.patch as any).taskId) {
      await requireTaskAccess(tx, actor, (op.patch as any).taskId, 'read');
    }
    if ('startAt' in patch) patch.startAt = patch.startAt ? new Date(patch.startAt) : null;
    if ('endAt' in patch) patch.endAt = patch.endAt ? new Date(patch.endAt) : null;

    const nextStart = ('startAt' in patch) ? patch.startAt : before.startAt;
    const nextEnd = ('endAt' in patch) ? patch.endAt : before.endAt;
    if (!nextStart || !nextEnd || new Date(nextEnd).getTime() <= new Date(nextStart).getTime()) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid startAt/endAt' });
    }

    const [after] = await tx
      .update(timeBlocks)
      .set({ ...patch, version: before.version + 1, updatedAt: new Date() })
      .where(eq(timeBlocks.id, before.id))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'timeblock.updated',
      resourceType: 'time_block',
      resourceId: before.id,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'timeblock.updated',
      aggregateType: 'time_block',
      aggregateId: before.id,
      payload: { time_block: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'timeblock.move') {
    const [before] = await tx
      .select()
      .from(timeBlocks)
      .where(and(eq(timeBlocks.workspaceId, actor.workspaceId), eq(timeBlocks.id, op.timeblockId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'TimeBlock not found' });

    if ((before as any).taskId) await requireTaskAccess(tx, actor, (before as any).taskId, 'read');

    if (typeof op.expectedVersion === 'number' && before.version !== op.expectedVersion) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Version conflict',
        details: { expected: op.expectedVersion, actual: before.version }
      });
    }

    const startAt = new Date(op.startAt);
    const endAt = new Date(op.endAt);
    if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime()) || endAt.getTime() <= startAt.getTime()) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid startAt/endAt' });
    }

    const [after] = await tx
      .update(timeBlocks)
      .set({ startAt, endAt, version: before.version + 1, updatedAt: new Date() })
      .where(eq(timeBlocks.id, before.id))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'timeblock.moved',
      resourceType: 'time_block',
      resourceId: before.id,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'timeblock.moved',
      aggregateType: 'time_block',
      aggregateId: before.id,
      payload: { time_block: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'timeblock.delete') {
    const [before] = await tx
      .select()
      .from(timeBlocks)
      .where(and(eq(timeBlocks.workspaceId, actor.workspaceId), eq(timeBlocks.id, op.timeblockId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'TimeBlock not found' });

    if ((before as any).taskId) await requireTaskAccess(tx, actor, (before as any).taskId, 'read');

    if (typeof op.expectedVersion === 'number' && before.version !== op.expectedVersion) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Version conflict',
        details: { expected: op.expectedVersion, actual: before.version }
      });
    }

    await tx.delete(timeBlocks).where(eq(timeBlocks.id, before.id));

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'timeblock.deleted',
      resourceType: 'time_block',
      resourceId: before.id,
      before,
      after: null
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'timeblock.deleted',
      aggregateType: 'time_block',
      aggregateId: before.id,
      payload: { timeblock_id: before.id, changeset_id: changesetId, actor }
    });

    return;
  }

  // Planning Preference operations
  if (op.type === 'planning_preference.create') {
    const now = new Date();
    const pref = op.preference;

    // If setting as default, unset other defaults first
    if (pref.isDefault) {
      await tx
        .update(planningPreferences)
        .set({ isDefault: false, updatedAt: now })
        .where(and(
          eq(planningPreferences.workspaceId, actor.workspaceId),
          eq(planningPreferences.isDefault, true)
        ));
    }

    const [created] = await tx
      .insert(planningPreferences)
      .values({
        id: pref.id as any,
        workspaceId: actor.workspaceId,
        userId: actor.actorType === 'human' ? actor.actorId : null,
        name: pref.name,
        isDefault: pref.isDefault ?? false,
        workStart: pref.workStart ?? '09:00',
        workEnd: pref.workEnd ?? '17:00',
        workDays: (pref.workDays ?? ['MO', 'TU', 'WE', 'TH', 'FR']) as any,
        defaultTaskMinutes: pref.defaultTaskMinutes ?? 30,
        maxTasksPerDay: pref.maxTasksPerDay ?? 20,
        createdAt: now,
        updatedAt: now
      })
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'planning_preference.created',
      resourceType: 'planning_preference',
      resourceId: created.id,
      before: null,
      after: created
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'planning_preference.created',
      aggregateType: 'planning_preference',
      aggregateId: created.id,
      payload: { preference: created, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'planning_preference.update') {
    const now = new Date();
    const [before] = await tx
      .select()
      .from(planningPreferences)
      .where(and(eq(planningPreferences.workspaceId, actor.workspaceId), eq(planningPreferences.id, op.preferenceId)))
      .limit(1);

    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Planning preference not found' });

    const patch = op.patch ?? {};

    // If setting as default, unset other defaults first
    if (patch.isDefault) {
      await tx
        .update(planningPreferences)
        .set({ isDefault: false, updatedAt: now })
        .where(and(
          eq(planningPreferences.workspaceId, actor.workspaceId),
          eq(planningPreferences.isDefault, true),
          ne(planningPreferences.id, op.preferenceId)
        ));
    }

    const next: any = {};
    if (typeof patch.name === 'string') next.name = patch.name;
    if (typeof patch.isDefault === 'boolean') next.isDefault = patch.isDefault;
    if (typeof patch.workStart === 'string') next.workStart = patch.workStart;
    if (typeof patch.workEnd === 'string') next.workEnd = patch.workEnd;
    if (Array.isArray(patch.workDays)) next.workDays = patch.workDays;
    if (typeof patch.defaultTaskMinutes === 'number') next.defaultTaskMinutes = patch.defaultTaskMinutes;
    if (typeof patch.maxTasksPerDay === 'number') next.maxTasksPerDay = patch.maxTasksPerDay;
    next.updatedAt = now;

    const [after] = await tx
      .update(planningPreferences)
      .set(next)
      .where(eq(planningPreferences.id, op.preferenceId))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'planning_preference.updated',
      resourceType: 'planning_preference',
      resourceId: op.preferenceId,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'planning_preference.updated',
      aggregateType: 'planning_preference',
      aggregateId: op.preferenceId,
      payload: { preference: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'planning_preference.delete') {
    const [before] = await tx
      .select()
      .from(planningPreferences)
      .where(and(eq(planningPreferences.workspaceId, actor.workspaceId), eq(planningPreferences.id, op.preferenceId)))
      .limit(1);

    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Planning preference not found' });

    await tx.delete(planningPreferences).where(eq(planningPreferences.id, op.preferenceId));

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'planning_preference.deleted',
      resourceType: 'planning_preference',
      resourceId: op.preferenceId,
      before,
      after: null
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'planning_preference.deleted',
      aggregateType: 'planning_preference',
      aggregateId: op.preferenceId,
      payload: { preference_id: op.preferenceId, changeset_id: changesetId, actor }
    });

    return;
  }

  // Unavailable Time operations
  if (op.type === 'unavailable_time.create') {
    const now = new Date();
    const u = op.unavailable;

    const [created] = await tx
      .insert(unavailableTimes)
      .values({
        id: u.id as any,
        workspaceId: actor.workspaceId,
        title: u.title,
        rrule: u.rrule ?? null,
        rruleTzid: u.rruleTzid ?? null,
        startTime: u.startTime,
        endTime: u.endTime,
        validFrom: u.validFrom ?? null,
        validUntil: u.validUntil ?? null,
        createdAt: now,
        updatedAt: now
      })
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'unavailable_time.created',
      resourceType: 'unavailable_time',
      resourceId: created.id,
      before: null,
      after: created
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'unavailable_time.created',
      aggregateType: 'unavailable_time',
      aggregateId: created.id,
      payload: { unavailable_time: created, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'unavailable_time.update') {
    const now = new Date();
    const [before] = await tx
      .select()
      .from(unavailableTimes)
      .where(and(eq(unavailableTimes.workspaceId, actor.workspaceId), eq(unavailableTimes.id, op.unavailableId)))
      .limit(1);

    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Unavailable time not found' });

    const patch = op.patch ?? {};
    const next: any = {};
    if (typeof patch.title === 'string') next.title = patch.title;
    if ('rrule' in patch) next.rrule = patch.rrule;
    if ('rruleTzid' in patch) next.rruleTzid = patch.rruleTzid;
    if (typeof patch.startTime === 'string') next.startTime = patch.startTime;
    if (typeof patch.endTime === 'string') next.endTime = patch.endTime;
    if ('validFrom' in patch) next.validFrom = patch.validFrom;
    if ('validUntil' in patch) next.validUntil = patch.validUntil;
    next.updatedAt = now;

    const [after] = await tx
      .update(unavailableTimes)
      .set(next)
      .where(eq(unavailableTimes.id, op.unavailableId))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'unavailable_time.updated',
      resourceType: 'unavailable_time',
      resourceId: op.unavailableId,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'unavailable_time.updated',
      aggregateType: 'unavailable_time',
      aggregateId: op.unavailableId,
      payload: { unavailable_time: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'unavailable_time.delete') {
    const [before] = await tx
      .select()
      .from(unavailableTimes)
      .where(and(eq(unavailableTimes.workspaceId, actor.workspaceId), eq(unavailableTimes.id, op.unavailableId)))
      .limit(1);

    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Unavailable time not found' });

    await tx.delete(unavailableTimes).where(eq(unavailableTimes.id, op.unavailableId));

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'unavailable_time.deleted',
      resourceType: 'unavailable_time',
      resourceId: op.unavailableId,
      before,
      after: null
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'unavailable_time.deleted',
      aggregateType: 'unavailable_time',
      aggregateId: op.unavailableId,
      payload: { unavailable_time_id: op.unavailableId, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'reminder.create') {
    const [task] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.id, op.taskId)))
      .limit(1);
    if (!task) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Task not found' });
    if (task.deletedAt) throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Task is deleted' });

    let remindAt: Date;
    let offsetMinutes: number | null = null;

    if (op.kind === 'absolute') {
      if (!op.remindAt) throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'remindAt is required for absolute reminder' });
      remindAt = new Date(op.remindAt);
    } else {
      const off = typeof op.offsetMinutes === 'number' ? op.offsetMinutes : 0;
      if (!task.dueAt) throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Task has no dueAt for relative reminder' });
      offsetMinutes = off;
      remindAt = new Date(new Date(task.dueAt).getTime() - off * 60 * 1000);
    }

    const tzid = op.tzid ?? null;
    const dedupeKey = `reminder:${task.id}:${op.kind}:${remindAt.toISOString()}:${offsetMinutes ?? ''}:${tzid ?? ''}`;

    const [row] = await tx
      .insert(reminders)
      .values({
        workspaceId: actor.workspaceId,
        taskId: task.id,
        kind: op.kind,
        remindAt,
        offsetMinutes,
        tzid,
        status: 'scheduled',
        dedupeKey,
        attempts: 0,
        nextAttemptAt: remindAt,
        lastError: null,
        updatedAt: new Date()
      })
      .onConflictDoNothing()
      .returning();

    // If conflict (dedupe), fetch the existing reminder.
    const created =
      row ??
      (
        await tx
          .select()
          .from(reminders)
          .where(and(eq(reminders.workspaceId, actor.workspaceId), eq(reminders.dedupeKey, dedupeKey)))
          .limit(1)
      )[0];

    if (!created) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create reminder' });

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'reminder.created',
      resourceType: 'task',
      resourceId: task.id,
      before: null,
      after: created
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'reminder.created',
      aggregateType: 'reminder',
      aggregateId: created.id,
      payload: { reminder: created, task_id: task.id, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'reminder.cancel') {
    const [before] = await tx
      .select()
      .from(reminders)
      .where(and(eq(reminders.workspaceId, actor.workspaceId), eq(reminders.id, op.reminderId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Reminder not found' });

    const [after] = await tx
      .update(reminders)
      .set({ status: 'canceled', updatedAt: new Date() })
      .where(eq(reminders.id, before.id))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'reminder.canceled',
      resourceType: 'task',
      resourceId: before.taskId,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'reminder.canceled',
      aggregateType: 'reminder',
      aggregateId: before.id,
      payload: { reminder_id: before.id, task_id: before.taskId, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'reminder.retry') {
    const [before] = await tx
      .select()
      .from(reminders)
      .where(and(eq(reminders.workspaceId, actor.workspaceId), eq(reminders.id, op.reminderId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Reminder not found' });
    if (before.status !== 'dead') {
      throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Only dead reminders can be retried (MVP)' });
    }

    const [after] = await tx
      .update(reminders)
      .set({
        status: 'scheduled',
        attempts: 0,
        lastError: null,
        nextAttemptAt: new Date(),
        updatedAt: new Date()
      })
      .where(eq(reminders.id, before.id))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'reminder.retried',
      resourceType: 'task',
      resourceId: before.taskId,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'reminder.retried',
      aggregateType: 'reminder',
      aggregateId: before.id,
      payload: { reminder_id: before.id, task_id: before.taskId, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'notification_settings.update') {
    const now = new Date();
    const [before] = await tx
      .select()
      .from(workspaceNotificationSettings)
      .where(eq(workspaceNotificationSettings.workspaceId, actor.workspaceId))
      .limit(1);

    const patch = op.patch ?? {};
    const base = before ?? defaultWorkspaceNotificationSettings(actor.workspaceId);

    const next = {
      remindersEnabled:
        typeof patch.remindersEnabled === 'boolean' ? patch.remindersEnabled : (base as any).remindersEnabled,
      approvalsEnabled:
        typeof patch.approvalsEnabled === 'boolean' ? patch.approvalsEnabled : (base as any).approvalsEnabled,
      agentFailuresEnabled:
        typeof patch.agentFailuresEnabled === 'boolean'
          ? patch.agentFailuresEnabled
          : (base as any).agentFailuresEnabled,
      syncFailuresEnabled:
        typeof patch.syncFailuresEnabled === 'boolean'
          ? patch.syncFailuresEnabled
          : (base as any).syncFailuresEnabled,
      dndEnabled: typeof patch.dndEnabled === 'boolean' ? patch.dndEnabled : (base as any).dndEnabled,
      dndStartMin: 'dndStartMin' in patch ? (patch.dndStartMin ?? null) : (base as any).dndStartMin,
      dndEndMin: 'dndEndMin' in patch ? (patch.dndEndMin ?? null) : (base as any).dndEndMin,
      tzid: 'tzid' in patch ? (patch.tzid ?? null) : (base as any).tzid
    };

    const [after] = before
      ? await tx
          .update(workspaceNotificationSettings)
          .set({ ...next, updatedAt: now })
          .where(eq(workspaceNotificationSettings.workspaceId, actor.workspaceId))
          .returning()
      : await tx
          .insert(workspaceNotificationSettings)
          .values({ workspaceId: actor.workspaceId, ...next, createdAt: now, updatedAt: now } as any)
          .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'notification_settings.updated',
      resourceType: 'notification_settings',
      resourceId: actor.workspaceId,
      before: before ?? null,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'notification_settings.updated',
      aggregateType: 'notification_settings',
      aggregateId: actor.workspaceId,
      payload: { settings: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'user_notification_settings.update') {
    // Only human users can update their own notification settings
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human users can update user notification settings' });
    }

    const now = new Date();
    const userId = actor.actorId;

    const [before] = await tx
      .select()
      .from(userNotificationSettings)
      .where(eq(userNotificationSettings.userId, userId))
      .limit(1);

    const patch = op.patch ?? {};
    const base = before ?? {
      userId,
      defaultReminderOffsetMinutes: null as number | null,
      emailEnabled: true,
      pushEnabled: true,
      dndEnabled: false,
      dndStartMin: null as number | null,
      dndEndMin: null as number | null,
      tzid: null as string | null
    };

    const next = {
      defaultReminderOffsetMinutes:
        'defaultReminderOffsetMinutes' in patch ? (patch.defaultReminderOffsetMinutes ?? null) : base.defaultReminderOffsetMinutes,
      emailEnabled: typeof patch.emailEnabled === 'boolean' ? patch.emailEnabled : base.emailEnabled,
      pushEnabled: typeof patch.pushEnabled === 'boolean' ? patch.pushEnabled : base.pushEnabled,
      dndEnabled: typeof patch.dndEnabled === 'boolean' ? patch.dndEnabled : base.dndEnabled,
      dndStartMin: 'dndStartMin' in patch ? (patch.dndStartMin ?? null) : base.dndStartMin,
      dndEndMin: 'dndEndMin' in patch ? (patch.dndEndMin ?? null) : base.dndEndMin,
      tzid: 'tzid' in patch ? (patch.tzid ?? null) : base.tzid
    };

    const [after] = before
      ? await tx
          .update(userNotificationSettings)
          .set({ ...next, updatedAt: now })
          .where(eq(userNotificationSettings.userId, userId))
          .returning()
      : await tx
          .insert(userNotificationSettings)
          .values({ userId, ...next, createdAt: now, updatedAt: now })
          .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'user_notification_settings.updated',
      resourceType: 'user_notification_settings',
      resourceId: userId,
      before: before ?? null,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'user_notification_settings.updated',
      aggregateType: 'user_notification_settings',
      aggregateId: userId,
      payload: { settings: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'device_notification_settings.update') {
    // Only human users can update device notification settings
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human users can update device notification settings' });
    }

    const now = new Date();

    // Verify device belongs to this user in this workspace
    const [device] = await tx
      .select()
      .from(pushDevices)
      .where(and(
        eq(pushDevices.id, op.deviceId),
        eq(pushDevices.workspaceId, actor.workspaceId),
        eq(pushDevices.userId, actor.actorId)
      ))
      .limit(1);

    if (!device) {
      throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Device not found or not owned by user' });
    }

    const [before] = await tx
      .select()
      .from(deviceNotificationSettings)
      .where(eq(deviceNotificationSettings.deviceId, op.deviceId))
      .limit(1);

    const patch = op.patch ?? {};
    const base = before ?? {
      deviceId: op.deviceId,
      pushEnabled: true,
      dndOverride: false
    };

    const next = {
      pushEnabled: typeof patch.pushEnabled === 'boolean' ? patch.pushEnabled : base.pushEnabled,
      dndOverride: typeof patch.dndOverride === 'boolean' ? patch.dndOverride : base.dndOverride
    };

    const [after] = before
      ? await tx
          .update(deviceNotificationSettings)
          .set({ ...next, updatedAt: now })
          .where(eq(deviceNotificationSettings.deviceId, op.deviceId))
          .returning()
      : await tx
          .insert(deviceNotificationSettings)
          .values({ deviceId: op.deviceId, ...next, createdAt: now, updatedAt: now })
          .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'device_notification_settings.updated',
      resourceType: 'device_notification_settings',
      resourceId: op.deviceId,
      before: before ?? null,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'device_notification_settings.updated',
      aggregateType: 'device_notification_settings',
      aggregateId: op.deviceId,
      payload: { settings: after, device_id: op.deviceId, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'approval_settings.update') {
    const now = new Date();
    const [before] = await tx
      .select()
      .from(workspaceApprovalSettings)
      .where(eq(workspaceApprovalSettings.workspaceId, actor.workspaceId))
      .limit(1);

    const patch = op.patch ?? {};
    const base = before ?? defaultWorkspaceApprovalSettings(actor.workspaceId);

    const next = {
      approverRoles: Array.isArray((patch as any).approverRoles) ? (patch as any).approverRoles : (base as any).approverRoles,
      approverUserIds: Array.isArray((patch as any).approverUserIds) ? (patch as any).approverUserIds : (base as any).approverUserIds,
      allowSelfApprove: typeof (patch as any).allowSelfApprove === 'boolean' ? (patch as any).allowSelfApprove : (base as any).allowSelfApprove,
      defaultTtlMinutes: 'defaultTtlMinutes' in (patch as any) ? ((patch as any).defaultTtlMinutes ?? null) : (base as any).defaultTtlMinutes ?? null,
      defaultSlaMinutes: 'defaultSlaMinutes' in (patch as any) ? ((patch as any).defaultSlaMinutes ?? null) : (base as any).defaultSlaMinutes ?? null,
      escalateAfterMinutes: 'escalateAfterMinutes' in (patch as any) ? ((patch as any).escalateAfterMinutes ?? null) : (base as any).escalateAfterMinutes ?? null
    };

    const [after] = before
      ? await tx
          .update(workspaceApprovalSettings)
          .set({ ...next, updatedAt: now } as any)
          .where(eq(workspaceApprovalSettings.workspaceId, actor.workspaceId))
          .returning()
      : await tx
          .insert(workspaceApprovalSettings)
          .values({ workspaceId: actor.workspaceId, ...next, createdAt: now, updatedAt: now } as any)
          .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'approval_settings.updated',
      resourceType: 'approval_settings',
      resourceId: actor.workspaceId,
      before: before ?? null,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'approval_settings.updated',
      aggregateType: 'approval_settings',
      aggregateId: actor.workspaceId,
      payload: { settings: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'workflow.create') {
    const now = new Date();
    const id = (op.workflow as any).id ?? randomUUID();

    const [after] = await tx
      .insert(workflows)
      .values({
        id,
        workspaceId: actor.workspaceId,
        name: op.workflow.name,
        enabled: op.workflow.enabled ?? true,
        trigger: op.workflow.trigger,
        actions: op.workflow.actions,
        maxRunsPerHour: op.workflow.maxRunsPerHour ?? 60,
        createdAt: now,
        updatedAt: now
      } as any)
      .returning();

    if (!after) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create workflow' });

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'workflow.created',
      resourceType: 'workflow',
      resourceId: after.id,
      before: null,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'workflow.created',
      aggregateType: 'workflow',
      aggregateId: after.id,
      payload: { workflow: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'workflow.update') {
    const now = new Date();
    const [before] = await tx
      .select()
      .from(workflows)
      .where(and(eq(workflows.workspaceId, actor.workspaceId), eq(workflows.id, op.workflowId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Workflow not found' });

    const patch: any = op.patch ?? {};
    const [after] = await tx
      .update(workflows)
      .set({
        name: typeof patch.name === 'string' ? patch.name : (before as any).name,
        enabled: typeof patch.enabled === 'boolean' ? patch.enabled : (before as any).enabled,
        trigger: 'trigger' in patch ? patch.trigger : (before as any).trigger,
        actions: 'actions' in patch ? patch.actions : (before as any).actions,
        maxRunsPerHour: typeof patch.maxRunsPerHour === 'number' ? patch.maxRunsPerHour : (before as any).maxRunsPerHour,
        updatedAt: now
      } as any)
      .where(eq(workflows.id, before.id))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'workflow.updated',
      resourceType: 'workflow',
      resourceId: before.id,
      before,
      after: after ?? before
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'workflow.updated',
      aggregateType: 'workflow',
      aggregateId: before.id,
      payload: { workflow: after ?? before, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'workflow.delete') {
    const [before] = await tx
      .select()
      .from(workflows)
      .where(and(eq(workflows.workspaceId, actor.workspaceId), eq(workflows.id, op.workflowId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Workflow not found' });

    await tx.delete(workflows).where(and(eq(workflows.workspaceId, actor.workspaceId), eq(workflows.id, before.id)));

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'workflow.deleted',
      resourceType: 'workflow',
      resourceId: before.id,
      before,
      after: null
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'workflow.deleted',
      aggregateType: 'workflow',
      aggregateId: before.id,
      payload: { workflow_id: before.id, changeset_id: changesetId, actor }
    });

    return;
  }

  const redactWebhook = (r: any) => (r ? { ...r, secret: '***' } : r);

  if (op.type === 'webhook.subscription.create') {
    const now = new Date();
    const id = (op.subscription as any).id ?? randomUUID();

    const [after] = await tx
      .insert(webhookSubscriptions)
      .values({
        id,
        workspaceId: actor.workspaceId,
        name: op.subscription.name,
        url: op.subscription.url,
        secret: op.subscription.secret,
        eventTypes: op.subscription.eventTypes ?? [],
        enabled: op.subscription.enabled ?? true,
        createdAt: now,
        updatedAt: now
      } as any)
      .returning();

    if (!after) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create webhook subscription' });

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'webhook.subscription.created',
      resourceType: 'webhook_subscription',
      resourceId: after.id,
      before: null,
      after: redactWebhook(after)
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'webhook.subscription.created',
      aggregateType: 'webhook_subscription',
      aggregateId: after.id,
      payload: { subscription: redactWebhook(after), changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'webhook.subscription.update') {
    const now = new Date();
    const [before] = await tx
      .select()
      .from(webhookSubscriptions)
      .where(and(eq(webhookSubscriptions.workspaceId, actor.workspaceId), eq(webhookSubscriptions.id, op.subscriptionId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Webhook subscription not found' });

    const patch: any = op.patch ?? {};
    const [after] = await tx
      .update(webhookSubscriptions)
      .set({
        name: typeof patch.name === 'string' ? patch.name : (before as any).name,
        url: typeof patch.url === 'string' ? patch.url : (before as any).url,
        secret: typeof patch.secret === 'string' ? patch.secret : (before as any).secret,
        eventTypes: Array.isArray(patch.eventTypes) ? patch.eventTypes : (before as any).eventTypes,
        enabled: typeof patch.enabled === 'boolean' ? patch.enabled : (before as any).enabled,
        updatedAt: now
      } as any)
      .where(eq(webhookSubscriptions.id, before.id))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'webhook.subscription.updated',
      resourceType: 'webhook_subscription',
      resourceId: before.id,
      before: redactWebhook(before),
      after: redactWebhook(after ?? before)
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'webhook.subscription.updated',
      aggregateType: 'webhook_subscription',
      aggregateId: before.id,
      payload: { subscription: redactWebhook(after ?? before), changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'webhook.subscription.delete') {
    const [before] = await tx
      .select()
      .from(webhookSubscriptions)
      .where(and(eq(webhookSubscriptions.workspaceId, actor.workspaceId), eq(webhookSubscriptions.id, op.subscriptionId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Webhook subscription not found' });

    await tx.delete(webhookSubscriptions).where(and(eq(webhookSubscriptions.workspaceId, actor.workspaceId), eq(webhookSubscriptions.id, before.id)));

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'webhook.subscription.deleted',
      resourceType: 'webhook_subscription',
      resourceId: before.id,
      before: redactWebhook(before),
      after: null
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'webhook.subscription.deleted',
      aggregateType: 'webhook_subscription',
      aggregateId: before.id,
      payload: { subscription_id: before.id, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'notification.ack') {
    const [before] = await tx
      .select()
      .from(notifications)
      .where(and(eq(notifications.workspaceId, actor.workspaceId), eq(notifications.id, op.notificationId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Notification not found' });
    const recipientUserId = getNotificationRecipientUserId(before as any);
    if (actor.actorType === 'human' && recipientUserId !== actor.actorId) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Cannot ack notification of another user' });
    }

    const [after] = await tx
      .update(notifications)
      .set({
        status: 'acked',
        ackedAt: new Date(),
        ackedByUserId: actor.actorType === 'human' ? actor.actorId : null
      })
      .where(eq(notifications.id, before.id))
      .returning();

    // Link ACK back to reminders via dedupeKey so we can stop retries / expose state.
    await tx
      .update(reminders)
      .set({ status: 'acked', updatedAt: new Date() })
      .where(and(eq(reminders.workspaceId, actor.workspaceId), eq(reminders.dedupeKey, before.dedupeKey)));

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'notification.acked',
      resourceType: before.resourceType,
      resourceId: before.resourceId,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'notification.acked',
      aggregateType: 'notification',
      aggregateId: before.id,
      payload: { notification_id: before.id, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'task.soft_delete') {
    const [before] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.id, op.taskId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Task not found' });
    await requireListAccess(tx, actor, (before as any).listId ?? null, 'write');

    if (typeof op.expectedVersion === 'number' && before.version !== op.expectedVersion) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Version conflict',
        details: { expected: op.expectedVersion, actual: before.version }
      });
    }

    const [after] = await tx
      .update(tasks)
      .set({ deletedAt: new Date(), version: before.version + 1, updatedAt: new Date() })
      .where(eq(tasks.id, before.id))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'task.deleted',
      resourceType: 'task',
      resourceId: before.id,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'task.deleted',
      aggregateType: 'task',
      aggregateId: before.id,
      payload: { task: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'task.restore') {
    const [before] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.id, op.taskId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Task not found' });
    await requireListAccess(tx, actor, (before as any).listId ?? null, 'write');

    if (typeof op.expectedVersion === 'number' && before.version !== op.expectedVersion) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Version conflict',
        details: { expected: op.expectedVersion, actual: before.version }
      });
    }

    const [after] = await tx
      .update(tasks)
      .set({ deletedAt: null, version: before.version + 1, updatedAt: new Date() })
      .where(eq(tasks.id, before.id))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'task.restored',
      resourceType: 'task',
      resourceId: before.id,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'task.restored',
      aggregateType: 'task',
      aggregateId: before.id,
      payload: { task: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'task.hard_delete') {
    // Policy is enforced in decidePolicy; keep a second guardrail here.
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can hard delete tasks (MVP)' });
    }
    requireWorkspaceRoleAtLeast(actor, 'boss');

    const [before] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.id, op.taskId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Task not found' });

    await requireListAccess(tx, actor, (before as any).listId ?? null, 'write');

    if (typeof op.expectedVersion === 'number' && before.version !== op.expectedVersion) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Version conflict',
        details: { expected: op.expectedVersion, actual: before.version }
      });
    }

    // Avoid implicit rewrites: refuse hard-delete when task has children.
    const childCountRes = await tx
      .select({ c: sql<number>`count(*)` })
      .from(tasks)
      .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.parentTaskId, before.id)));
    const childCount = Number((childCountRes?.[0] as any)?.c ?? 0);
    if (childCount > 0) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Task has child tasks; detach or delete children first',
        details: { child_count: childCount }
      });
    }

    // Cleanup rows that use composite FKs (no ON DELETE CASCADE).
    await tx
      .delete(taskInstanceOverrides)
      .where(and(eq(taskInstanceOverrides.workspaceId, actor.workspaceId), eq(taskInstanceOverrides.taskId, before.id)));
    await tx
      .delete(reminders)
      .where(and(eq(reminders.workspaceId, actor.workspaceId), eq(reminders.taskId, before.id)));

    // Best-effort cleanup of notifications tied to the task (no FK).
    await tx
      .delete(notifications)
      .where(and(eq(notifications.workspaceId, actor.workspaceId), eq(notifications.resourceType, 'task'), eq(notifications.resourceId, before.id)));

    await tx
      .delete(tasks)
      .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.id, before.id)));

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'task.hard_deleted',
      resourceType: 'task',
      resourceId: before.id,
      before,
      after: null
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'task.hard_deleted',
      aggregateType: 'task',
      aggregateId: before.id,
      payload: { task_id: before.id, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'focus_session.start') {
    // Personal module: only humans can start focus sessions in MVP.
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can start focus sessions (MVP)' });
    }
    requireWorkspaceRoleAtLeast(actor, 'employee');

    const now = new Date();
    const id = op.session.id ?? randomUUID();
    const startedAt = op.session.startedAt ? new Date(op.session.startedAt) : now;
    if (Number.isNaN(startedAt.getTime())) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid startedAt' });
    }

    let taskId: string | null = (op.session.taskId ?? null) as any;
    if (taskId) {
      const t = await requireTaskAccess(tx, actor, taskId, 'read');
      if ((t as any).deletedAt) throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Task is deleted' });
      taskId = t.id;
    }

    const [row] = await tx
      .insert(focusSessions)
      .values({
        id,
        workspaceId: actor.workspaceId,
        userId: actor.actorId,
        taskId,
        kind: op.session.kind ?? 'pomodoro',
        title: typeof op.session.title === 'string' ? op.session.title : '',
        plannedSeconds: typeof op.session.plannedSeconds === 'number' ? op.session.plannedSeconds : 1500,
        startedAt,
        endedAt: null,
        status: 'running',
        version: 0,
        createdAt: now,
        updatedAt: now
      } as any)
      .onConflictDoNothing()
      .returning();

    const created =
      row ??
      (
        await tx
          .select()
          .from(focusSessions)
          .where(and(eq(focusSessions.workspaceId, actor.workspaceId), eq(focusSessions.id, id)))
          .limit(1)
      )[0];
    if (!created) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to start focus session' });

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'focus_session.started',
      resourceType: 'focus_session',
      resourceId: created.id,
      before: null,
      after: created
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'focus_session.started',
      aggregateType: 'focus_session',
      aggregateId: created.id,
      payload: { focus_session: created, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'focus_session.finish' || op.type === 'focus_session.cancel') {
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can modify focus sessions (MVP)' });
    }
    requireWorkspaceRoleAtLeast(actor, 'employee');

    const now = new Date();
    const endedAt = op.endedAt ? new Date(op.endedAt) : now;
    if (Number.isNaN(endedAt.getTime())) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid endedAt' });
    }

    const [before] = await tx
      .select()
      .from(focusSessions)
      .where(and(eq(focusSessions.workspaceId, actor.workspaceId), eq(focusSessions.id, op.sessionId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Focus session not found' });
    if ((before as any).userId !== actor.actorId) {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Focus session is not accessible' });
    }

    if (typeof (op as any).expectedVersion === 'number' && (before as any).version !== (op as any).expectedVersion) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Version conflict',
        details: { expected: (op as any).expectedVersion, actual: (before as any).version }
      });
    }

    if (String((before as any).status) !== 'running') {
      throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Focus session is not running' });
    }

    const nextStatus = op.type === 'focus_session.finish' ? 'finished' : 'canceled';
    const [after] = await tx
      .update(focusSessions)
      .set({ status: nextStatus, endedAt, version: (before as any).version + 1, updatedAt: now })
      .where(eq(focusSessions.id, before.id))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: nextStatus === 'finished' ? 'focus_session.finished' : 'focus_session.canceled',
      resourceType: 'focus_session',
      resourceId: before.id,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: nextStatus === 'finished' ? 'focus_session.finished' : 'focus_session.canceled',
      aggregateType: 'focus_session',
      aggregateId: before.id,
      payload: { focus_session: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'habit.create') {
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can create habits (MVP)' });
    }
    requireWorkspaceRoleAtLeast(actor, 'employee');

    const now = new Date();
    const id = op.habit.id ?? randomUUID();
    const [row] = await tx
      .insert(habits)
      .values({
        id,
        workspaceId: actor.workspaceId,
        title: op.habit.title,
        notes: op.habit.notes ?? '',
        rrule: op.habit.rrule ?? null,
        rruleTzid: op.habit.rruleTzid ?? null,
        targetPerDay: typeof op.habit.targetPerDay === 'number' ? op.habit.targetPerDay : 1,
        unit: op.habit.unit ?? '次',
        archivedAt: null,
        version: 0,
        createdAt: now,
        updatedAt: now
      } as any)
      .onConflictDoNothing()
      .returning();

    const created =
      row ??
      (
        await tx
          .select()
          .from(habits)
          .where(and(eq(habits.workspaceId, actor.workspaceId), eq(habits.id, id)))
          .limit(1)
      )[0];
    if (!created) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create habit' });

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'habit.created',
      resourceType: 'habit',
      resourceId: created.id,
      before: null,
      after: created
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'habit.created',
      aggregateType: 'habit',
      aggregateId: created.id,
      payload: { habit: created, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'habit.update') {
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can update habits (MVP)' });
    }
    requireWorkspaceRoleAtLeast(actor, 'employee');

    const [before] = await tx
      .select()
      .from(habits)
      .where(and(eq(habits.workspaceId, actor.workspaceId), eq(habits.id, op.habitId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Habit not found' });

    if (typeof op.expectedVersion === 'number' && (before as any).version !== op.expectedVersion) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Version conflict',
        details: { expected: op.expectedVersion, actual: (before as any).version }
      });
    }

    const patch: any = {};
    if (Object.prototype.hasOwnProperty.call(op.patch, 'title')) patch.title = (op.patch as any).title;
    if (Object.prototype.hasOwnProperty.call(op.patch, 'notes')) patch.notes = (op.patch as any).notes ?? '';
    if (Object.prototype.hasOwnProperty.call(op.patch, 'rrule')) patch.rrule = (op.patch as any).rrule ?? null;
    if (Object.prototype.hasOwnProperty.call(op.patch, 'rruleTzid')) patch.rruleTzid = (op.patch as any).rruleTzid ?? null;
    if (Object.prototype.hasOwnProperty.call(op.patch, 'targetPerDay')) patch.targetPerDay = (op.patch as any).targetPerDay;
    if (Object.prototype.hasOwnProperty.call(op.patch, 'unit')) patch.unit = (op.patch as any).unit;
    patch.version = (before as any).version + 1;
    patch.updatedAt = new Date();

    const [after] = await tx
      .update(habits)
      .set(patch)
      .where(eq(habits.id, before.id))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'habit.updated',
      resourceType: 'habit',
      resourceId: before.id,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'habit.updated',
      aggregateType: 'habit',
      aggregateId: before.id,
      payload: { habit: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'habit.archive' || op.type === 'habit.restore') {
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can modify habits (MVP)' });
    }
    requireWorkspaceRoleAtLeast(actor, 'employee');

    const [before] = await tx
      .select()
      .from(habits)
      .where(and(eq(habits.workspaceId, actor.workspaceId), eq(habits.id, op.habitId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Habit not found' });

    if (typeof op.expectedVersion === 'number' && (before as any).version !== op.expectedVersion) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Version conflict',
        details: { expected: op.expectedVersion, actual: (before as any).version }
      });
    }

    const now = new Date();
    const nextArchivedAt = op.type === 'habit.archive' ? now : null;
    const [after] = await tx
      .update(habits)
      .set({ archivedAt: nextArchivedAt, version: (before as any).version + 1, updatedAt: now })
      .where(eq(habits.id, before.id))
      .returning();

    const ev = op.type === 'habit.archive' ? 'habit.archived' : 'habit.restored';
    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: ev,
      resourceType: 'habit',
      resourceId: before.id,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: ev,
      aggregateType: 'habit',
      aggregateId: before.id,
      payload: { habit: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'habit.entry.set') {
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can update habit entries (MVP)' });
    }
    requireWorkspaceRoleAtLeast(actor, 'employee');

    const [habit] = await tx
      .select()
      .from(habits)
      .where(and(eq(habits.workspaceId, actor.workspaceId), eq(habits.id, op.habitId)))
      .limit(1);
    if (!habit) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Habit not found' });
    if ((habit as any).archivedAt) throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Habit is archived' });

    const keyDay = String(op.day ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(keyDay)) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid day' });
    }

    const [before] = await tx
      .select()
      .from(habitEntries)
      .where(and(eq(habitEntries.workspaceId, actor.workspaceId), eq(habitEntries.habitId, op.habitId), eq(habitEntries.day, keyDay)))
      .limit(1);

    const now = new Date();
    const status = op.status ?? 'active';

    const [row] = await tx
      .insert(habitEntries)
      .values({
        workspaceId: actor.workspaceId,
        habitId: op.habitId,
        day: keyDay,
        count: op.count,
        status,
        createdAt: now,
        updatedAt: now
      } as any)
      .onConflictDoUpdate({
        target: [habitEntries.workspaceId, habitEntries.habitId, habitEntries.day],
        set: { count: op.count, status, updatedAt: now }
      })
      .returning();
    if (!row) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to set habit entry' });

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'habit.entry.set',
      resourceType: 'habit_entry',
      resourceId: row.id,
      before: before ?? null,
      after: row
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'habit.entry.set',
      aggregateType: 'habit_entry',
      aggregateId: row.id,
      payload: { entry: row, habit_id: op.habitId, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'anniversary.create') {
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can create anniversaries (MVP)' });
    }
    requireWorkspaceRoleAtLeast(actor, 'employee');

    const now = new Date();
    const id = op.anniversary.id ?? randomUUID();
    const date = String(op.anniversary.date ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid date' });
    }

    const [row] = await tx
      .insert(anniversaries)
      .values({
        id,
        workspaceId: actor.workspaceId,
        title: op.anniversary.title,
        date,
        tzid: op.anniversary.tzid ?? null,
        isYearly: typeof op.anniversary.isYearly === 'boolean' ? op.anniversary.isYearly : true,
        notes: op.anniversary.notes ?? '',
        deletedAt: null,
        version: 0,
        createdAt: now,
        updatedAt: now
      } as any)
      .onConflictDoNothing()
      .returning();

    const created =
      row ??
      (
        await tx
          .select()
          .from(anniversaries)
          .where(and(eq(anniversaries.workspaceId, actor.workspaceId), eq(anniversaries.id, id)))
          .limit(1)
      )[0];
    if (!created) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to create anniversary' });

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'anniversary.created',
      resourceType: 'anniversary',
      resourceId: created.id,
      before: null,
      after: created
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'anniversary.created',
      aggregateType: 'anniversary',
      aggregateId: created.id,
      payload: { anniversary: created, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'anniversary.update') {
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can update anniversaries (MVP)' });
    }
    requireWorkspaceRoleAtLeast(actor, 'employee');

    const [before] = await tx
      .select()
      .from(anniversaries)
      .where(and(eq(anniversaries.workspaceId, actor.workspaceId), eq(anniversaries.id, op.anniversaryId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Anniversary not found' });

    if (typeof op.expectedVersion === 'number' && (before as any).version !== op.expectedVersion) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Version conflict',
        details: { expected: op.expectedVersion, actual: (before as any).version }
      });
    }

    const patch: any = {};
    if (Object.prototype.hasOwnProperty.call(op.patch, 'title')) patch.title = (op.patch as any).title;
    if (Object.prototype.hasOwnProperty.call(op.patch, 'date')) {
      const d = String((op.patch as any).date ?? '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
        throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'Invalid date' });
      }
      patch.date = d;
    }
    if (Object.prototype.hasOwnProperty.call(op.patch, 'tzid')) patch.tzid = (op.patch as any).tzid ?? null;
    if (Object.prototype.hasOwnProperty.call(op.patch, 'isYearly')) patch.isYearly = (op.patch as any).isYearly;
    if (Object.prototype.hasOwnProperty.call(op.patch, 'notes')) patch.notes = (op.patch as any).notes ?? '';
    patch.version = (before as any).version + 1;
    patch.updatedAt = new Date();

    const [after] = await tx
      .update(anniversaries)
      .set(patch)
      .where(eq(anniversaries.id, before.id))
      .returning();

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'anniversary.updated',
      resourceType: 'anniversary',
      resourceId: before.id,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'anniversary.updated',
      aggregateType: 'anniversary',
      aggregateId: before.id,
      payload: { anniversary: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'anniversary.soft_delete' || op.type === 'anniversary.restore') {
    if (actor.actorType !== 'human') {
      throw new ApiError({ code: 'FORBIDDEN', statusCode: 403, message: 'Only human can modify anniversaries (MVP)' });
    }
    requireWorkspaceRoleAtLeast(actor, 'employee');

    const [before] = await tx
      .select()
      .from(anniversaries)
      .where(and(eq(anniversaries.workspaceId, actor.workspaceId), eq(anniversaries.id, op.anniversaryId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Anniversary not found' });

    if (typeof op.expectedVersion === 'number' && (before as any).version !== op.expectedVersion) {
      throw new ApiError({
        code: 'CONFLICT',
        statusCode: 409,
        message: 'Version conflict',
        details: { expected: op.expectedVersion, actual: (before as any).version }
      });
    }

    const now = new Date();
    const nextDeletedAt = op.type === 'anniversary.soft_delete' ? now : null;
    const [after] = await tx
      .update(anniversaries)
      .set({ deletedAt: nextDeletedAt, version: (before as any).version + 1, updatedAt: now })
      .where(eq(anniversaries.id, before.id))
      .returning();

    const ev = op.type === 'anniversary.soft_delete' ? 'anniversary.deleted' : 'anniversary.restored';
    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: ev,
      resourceType: 'anniversary',
      resourceId: before.id,
      before,
      after
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: ev,
      aggregateType: 'anniversary',
      aggregateId: before.id,
      payload: { anniversary: after, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'task.link.add') {
    const [task] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.id, op.taskId)))
      .limit(1);
    if (!task) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Task not found' });
    if (task.deletedAt) throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Task is deleted' });
    await requireListAccess(tx, actor, (task as any).listId ?? null, 'write');

    const url = String(op.link.url ?? '').trim();
    if (!url) throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'url is required' });
    const title = typeof op.link.title === 'string' ? op.link.title : null;

    const [ins] = await tx
      .insert(taskLinks)
      .values({
        workspaceId: actor.workspaceId,
        taskId: task.id,
        url,
        title
      })
      .onConflictDoNothing()
      .returning();

    const created =
      ins ??
      (
        await tx
          .select()
          .from(taskLinks)
          .where(and(eq(taskLinks.workspaceId, actor.workspaceId), eq(taskLinks.taskId, task.id), eq(taskLinks.url, url)))
          .limit(1)
      )[0];

    if (!created) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to add link' });

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'task.link.added',
      resourceType: 'task_link',
      resourceId: created.id,
      before: null,
      after: created
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'task.link.added',
      aggregateType: 'task_link',
      aggregateId: created.id,
      payload: { link: created, task_id: task.id, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'task.link.remove') {
    const [before] = await tx
      .select()
      .from(taskLinks)
      .where(and(eq(taskLinks.workspaceId, actor.workspaceId), eq(taskLinks.id, op.linkId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Link not found' });
    await requireTaskAccess(tx, actor, (before as any).taskId, 'write');

    await tx.delete(taskLinks).where(and(eq(taskLinks.workspaceId, actor.workspaceId), eq(taskLinks.id, before.id)));

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'task.link.removed',
      resourceType: 'task_link',
      resourceId: before.id,
      before,
      after: null
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'task.link.removed',
      aggregateType: 'task_link',
      aggregateId: before.id,
      payload: { link_id: before.id, task_id: before.taskId, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'task.attachment.add') {
    const [task] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, actor.workspaceId), eq(tasks.id, op.taskId)))
      .limit(1);
    if (!task) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Task not found' });
    if (task.deletedAt) throw new ApiError({ code: 'CONFLICT', statusCode: 409, message: 'Task is deleted' });
    await requireListAccess(tx, actor, (task as any).listId ?? null, 'write');

    const url = String(op.attachment.url ?? '').trim();
    if (!url) throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: 'url is required' });
    const title = typeof op.attachment.title === 'string' ? op.attachment.title : null;
    const contentType = typeof op.attachment.contentType === 'string' ? op.attachment.contentType : null;
    const bytes = typeof op.attachment.bytes === 'number' ? op.attachment.bytes : null;

    const [ins] = await tx
      .insert(taskAttachments)
      .values({
        workspaceId: actor.workspaceId,
        taskId: task.id,
        url,
        title,
        contentType,
        bytes
      })
      .onConflictDoNothing()
      .returning();

    const created =
      ins ??
      (
        await tx
          .select()
          .from(taskAttachments)
          .where(and(eq(taskAttachments.workspaceId, actor.workspaceId), eq(taskAttachments.taskId, task.id), eq(taskAttachments.url, url)))
          .limit(1)
      )[0];

    if (!created) throw new ApiError({ code: 'INTERNAL', statusCode: 500, message: 'Failed to add attachment' });

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'task.attachment.added',
      resourceType: 'task_attachment',
      resourceId: created.id,
      before: null,
      after: created
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'task.attachment.added',
      aggregateType: 'task_attachment',
      aggregateId: created.id,
      payload: { attachment: created, task_id: task.id, changeset_id: changesetId, actor }
    });

    return;
  }

  if (op.type === 'task.attachment.remove') {
    const [before] = await tx
      .select()
      .from(taskAttachments)
      .where(and(eq(taskAttachments.workspaceId, actor.workspaceId), eq(taskAttachments.id, op.attachmentId)))
      .limit(1);
    if (!before) throw new ApiError({ code: 'NOT_FOUND', statusCode: 404, message: 'Attachment not found' });
    await requireTaskAccess(tx, actor, (before as any).taskId, 'write');

    await tx.delete(taskAttachments).where(and(eq(taskAttachments.workspaceId, actor.workspaceId), eq(taskAttachments.id, before.id)));

    await tx.insert(auditEvents).values({
      workspaceId: actor.workspaceId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      requestId,
      changesetId,
      agentRunId,
      eventType: 'task.attachment.removed',
      resourceType: 'task_attachment',
      resourceId: before.id,
      before,
      after: null
    });

    await tx.insert(outboxEvents).values({
      workspaceId: actor.workspaceId,
      eventType: 'task.attachment.removed',
      aggregateType: 'task_attachment',
      aggregateId: before.id,
      payload: { attachment_id: before.id, task_id: before.taskId, changeset_id: changesetId, actor }
    });

    return;
  }

  if (
    op.type === 'workspace.create' ||
    op.type === 'workspace.invite' ||
    op.type === 'workspace.invitation.accept' ||
    op.type === 'workspace.invitation.decline' ||
    op.type === 'workspace.leave'
  ) {
    throw new ApiError({
      code: 'VALIDATION_ERROR',
      statusCode: 400,
      message: `Unsupported op in applyOperation: ${op.type}`
    });
  }

  const _exhaustive: never = op;
  throw new ApiError({ code: 'VALIDATION_ERROR', statusCode: 400, message: `Unknown op ${(op as any).type}` });
}

async function getOrCreateSystemActor(app: FastifyInstance, workspaceId: string): Promise<Actor> {
  // For MVP, we store a single system token per workspace.
  // If missing, we create one. The secret itself is not returned from the API.
  const systemActorId = '00000000-0000-0000-0000-000000000000';

  const rows = await app.db
    .select()
    .from(authTokens)
    .where(
      and(
        eq(authTokens.workspaceId, workspaceId),
        eq(authTokens.actorType, 'system'),
        eq(authTokens.actorId, systemActorId)
      )
    )
    .limit(1);

  if (!rows[0]) {
    const secret = `sys_${randomUUID().replaceAll('-', '')}`;
    const hash = sha256Hex(secret);
    await app.db.insert(authTokens).values({
      workspaceId,
      actorType: 'system',
      actorId: systemActorId,
      tokenHash: hash,
      scopes: ['read', 'write', 'approve']
    });
  }

  return {
    workspaceId,
    actorType: 'system',
    actorId: systemActorId,
    scopes: ['read', 'write', 'approve']
  };
}
