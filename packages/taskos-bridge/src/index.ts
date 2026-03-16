import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { resolveBridgeConfig } from "./config.js";
import { handleTaskOsAgentEnd } from "./hooks/taskos-agent-end.js";
import { resolveTaskOsModelOverride } from "./hooks/taskos-model-override.js";
import { createTaskOsTaskCreateTool } from "./tools/taskos-task-create.js";
import { createTaskOsTaskUpdateTool } from "./tools/taskos-task-update.js";
import { createTaskOsAssignedWebhookHandler } from "./webhooks/taskos-assigned-webhook.js";
import { startTaskOsEventsPoller } from "./pollers/taskos-events-poller.js";

const plugin = {
  id: "taskos-bridge",
  name: "Task OS Bridge",
  description: "OpenClaw bridge skeleton for Task OS task writes and assignment sync.",
  register(api: OpenClawPluginApi) {
    const config = resolveBridgeConfig(api.pluginConfig);

    api.registerTool(
      createTaskOsTaskCreateTool({
        config,
        logger: api.logger
      }),
      { optional: true }
    );

    api.registerTool(
      createTaskOsTaskUpdateTool({
        config,
        logger: api.logger
      }),
      { optional: true }
    );

    api.on("agent_end", async (event, context) => {
      await handleTaskOsAgentEnd({
        config,
        logger: api.logger,
        event,
        context
      });
    });

    // Force Task OS runs onto a known tool-schema-compatible model/provider.
    api.on("before_model_resolve", (_event, context) => {
      return resolveTaskOsModelOverride({
        config,
        logger: api.logger,
        context: context as Record<string, unknown>
      });
    });

    // Fallback hook name for runtimes that resolve model in before_agent_start.
    api.on("before_agent_start", (_event, context) => {
      return resolveTaskOsModelOverride({
        config,
        logger: api.logger,
        context: context as Record<string, unknown>
      });
    });

    api.registerHttpRoute({
      path: "/plugins/taskos-bridge/health",
      auth: "gateway",
      handler: async (_req, res) => {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            ok: true,
            plugin: "taskos-bridge"
          })
        );
        return true;
      }
    });

    api.registerHttpRoute({
      path: config.inboundPath,
      auth: "plugin",
      handler: createTaskOsAssignedWebhookHandler({
        config,
        logger: api.logger
      })
    });

    startTaskOsEventsPoller({
      config,
      logger: api.logger
    });
  }
};

export default plugin;
