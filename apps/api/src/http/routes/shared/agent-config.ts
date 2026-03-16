import { z } from 'zod';

export const AgentWebhookConfigInputSchema = z.object({
  url: z.string().url(),
  secret: z.string().min(1).optional(),
  events: z.array(z.enum(['task.assigned', 'task.updated', 'task.unassigned', 'agent.ping'])).optional(),
  retryPolicy: z.object({
    maxRetries: z.number().int().min(0).max(10),
    backoffMs: z.number().int().min(100).max(120_000)
  }).optional()
});

export const AgentConfigInputSchema = z.object({
  model: z.string().optional(),
  temperature: z.number().optional(),
  systemPrompt: z.string().optional(),
  webhook: AgentWebhookConfigInputSchema.optional()
});

export function readAgentWebhookUrlFromConfig(config: unknown): string | undefined {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return undefined;
  const webhook = (config as Record<string, unknown>).webhook;
  if (typeof webhook !== 'object' || webhook === null || Array.isArray(webhook)) return undefined;
  const rawUrl = (webhook as Record<string, unknown>).url;
  if (typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
