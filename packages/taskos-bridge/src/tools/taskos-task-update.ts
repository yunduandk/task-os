import { Type } from "@sinclair/typebox";
import type { AnyAgentTool } from "openclaw/plugin-sdk";
import type { PluginLogger } from "openclaw/plugin-sdk";
import type { TaskUpdateOperation } from "../types.js";
import type { ResolvedTaskOsBridgeConfig } from "../types.js";
import { TaskOsClient } from "../taskos-client.js";

type UpdateArgs = {
  taskId: string;
  patch: {
    listId?: string | null;
    title?: string;
    description?: string;
    status?: "todo" | "doing" | "done" | "canceled" | "draft";
    priority?: number;
    dueAt?: string | null;
    tags?: string[];
    notifyUserId?: string | "me" | null;
    assigneeAgentId?: string | null;
  };
  expectedVersion?: number;
  idempotencyKey?: string;
  dryRun?: boolean;
};

export function createTaskOsTaskUpdateTool(params: {
  config: ResolvedTaskOsBridgeConfig;
  logger: PluginLogger;
}): AnyAgentTool {
  const client = new TaskOsClient(params.config);

  return {
    name: "taskos_task_update",
    description: "Update a Task OS task through changesets and optionally auto-apply when policy allows.",
    parameters: Type.Object({
      taskId: Type.String(),
      patch: Type.Object(
        {
          listId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          title: Type.Optional(Type.String()),
          description: Type.Optional(Type.String()),
          status: Type.Optional(
            Type.Union([
              Type.Literal("todo"),
              Type.Literal("doing"),
              Type.Literal("done"),
              Type.Literal("canceled"),
              Type.Literal("draft")
            ])
          ),
          priority: Type.Optional(Type.Number()),
          dueAt: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          tags: Type.Optional(Type.Array(Type.String())),
          notifyUserId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          assigneeAgentId: Type.Optional(Type.Union([Type.String(), Type.Null()]))
        },
        { additionalProperties: false }
      ),
      expectedVersion: Type.Optional(Type.Number()),
      idempotencyKey: Type.Optional(Type.String()),
      dryRun: Type.Optional(Type.Boolean())
    }),
    async execute(id: string, rawArgs: Record<string, unknown>) {
      const args = rawArgs as unknown as UpdateArgs;
      if (!args.patch || Object.keys(args.patch).length === 0) {
        throw new Error("taskos_task_update.patch must not be empty");
      }

      const idempotencyKey = args.idempotencyKey?.trim() || `taskos_bridge:update:${id}`;
      const operation: TaskUpdateOperation = {
        type: "task.update",
        taskId: args.taskId,
        patch: args.patch,
        ...(typeof args.expectedVersion === "number"
          ? { expectedVersion: args.expectedVersion }
          : {})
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
        `taskos-bridge update result changeset=${changesetId} decision=${policyDecision} status=${statusText}`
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
