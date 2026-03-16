declare module "openclaw/plugin-sdk" {
  import type { IncomingMessage, ServerResponse } from "node:http";

  export type ToolExecuteResult = {
    content: Array<{
      type: string;
      text: string;
    }>;
  };

  export interface AnyAgentTool {
    name: string;
    description: string;
    parameters: unknown;
    execute(id: string, rawArgs: Record<string, unknown>): Promise<ToolExecuteResult> | ToolExecuteResult;
  }

  export interface PluginLogger {
    info(message: string): void;
    warn(message: string): void;
    error(message: string): void;
    debug?(message: string): void;
  }

  export interface PluginHookAgentEndEvent {
    success: boolean;
    error?: string;
    [key: string]: unknown;
  }

  export interface PluginHookAgentContext {
    sessionKey?: string;
    [key: string]: unknown;
  }

  export interface OpenClawPluginApi {
    pluginConfig?: Record<string, unknown>;
    logger: PluginLogger;
    registerTool(tool: AnyAgentTool, options?: { optional?: boolean }): void;
    on(
      event: "agent_end",
      handler: (event: PluginHookAgentEndEvent, context: PluginHookAgentContext) => Promise<void> | void
    ): void;
    on(
      event: string,
      handler: (event: Record<string, unknown>, context: PluginHookAgentContext) => Promise<unknown> | unknown
    ): void;
    registerHttpRoute(route: {
      path: string;
      auth: "gateway" | "plugin";
      handler: (req: IncomingMessage, res: ServerResponse) => Promise<boolean | void> | boolean | void;
    }): void;
  }
}
