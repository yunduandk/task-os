import { Type } from "@sinclair/typebox";
import type { AnyAgentTool } from "openclaw/plugin-sdk";
import type { PluginLogger } from "openclaw/plugin-sdk";
import type { ResolvedTaskOsBridgeConfig } from "../types.js";
import { TaskOsClient } from "../taskos-client.js";

type CreateArgs = {
  title: string;
  description?: string;
  listId?: string;
  status?: "todo" | "doing" | "done" | "canceled" | "draft";
  priority?: number;
  dueAt?: string;
  tags?: string[];
  notifyUserId?: string | null;
  sourceRef?: string;
  assigneeAgentId?: string;
  assignmentType?: "solo" | "collaborative";
  idempotencyKey?: string;
  dryRun?: boolean;
};

export function createTaskOsTaskCreateTool(params: {
  config: ResolvedTaskOsBridgeConfig;
  logger: PluginLogger;
}): AnyAgentTool {
  const client = new TaskOsClient(params.config);

  return {
    name: "taskos_task_create",
    description: "Create a Task OS task through changesets and optionally auto-apply when policy allows.",
    parameters: Type.Object({
      title: Type.String({ minLength: 1 }),
      description: Type.Optional(Type.String()),
      listId: Type.Optional(Type.String()),
      status: Type.Optional(Type.Union([
        Type.Literal("todo"),
        Type.Literal("doing"),
        Type.Literal("done"),
        Type.Literal("canceled"),
        Type.Literal("draft")
      ])),
      priority: Type.Optional(Type.Number()),
      dueAt: Type.Optional(Type.String()),
      tags: Type.Optional(Type.Array(Type.String())),
      notifyUserId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      sourceRef: Type.Optional(Type.String()),
      assigneeAgentId: Type.Optional(Type.String()),
      assignmentType: Type.Optional(Type.Union([Type.Literal("solo"), Type.Literal("collaborative")])),
      idempotencyKey: Type.Optional(Type.String()),
      dryRun: Type.Optional(Type.Boolean())
    }),
    async execute(id: string, rawArgs: Record<string, unknown>) {
      const args = rawArgs as unknown as CreateArgs;
      const idempotencyKey = args.idempotencyKey?.trim() || `taskos_bridge:create:${id}`;
      const listId = args.listId ?? params.config.defaultListId;

      const operation = {
        type: "task.create" as const,
        task: {
          listId,
          title: args.title,
          description: args.description,
          status: args.status,
          priority: args.priority,
          dueAt: args.dueAt,
          tags: args.tags,
          notifyUserId: args.notifyUserId ?? "me",
          sourceRef: args.sourceRef ?? "openclaw.taskos-bridge",
          ...(args.assigneeAgentId
            ? {
                agentAssignment: {
                  agentId: args.assigneeAgentId,
                  assignmentType: args.assignmentType ?? "solo"
                }
              }
            : {})
        }
      };

      const result = await client.proposeAndMaybeApply({
        idempotencyKey,
        operations: [operation],
        dryRun: args.dryRun
      });

      const changesetId = result.proposed.changeset.id;
      const policyDecision = result.proposed.changeset.policyDecision ?? "unknown";
      const statusText = result.autoApplied ? "auto_applied" : "proposed";

      params.logger.info(
        `taskos-bridge create result changeset=${changesetId} decision=${policyDecision} status=${statusText}`
      );

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: true,
                status: statusText,
                changesetId,
                policyDecision,
                policyReason: result.proposed.changeset.policyReason ?? null,
                applied: result.applied?.applied === true
              },
              null,
              2
            )
          }
        ]
      };
    }
  };
}
