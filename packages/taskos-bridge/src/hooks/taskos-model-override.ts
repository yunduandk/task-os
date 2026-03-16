import type { PluginLogger } from "openclaw/plugin-sdk";
import type { ResolvedTaskOsBridgeConfig } from "../types.js";

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isTaskOsSessionKey(sessionKey: string | undefined, sessionPrefix: string): boolean {
  if (!sessionKey) return false;
  if (sessionKey.startsWith(sessionPrefix)) return true;
  const normalizedPrefix = sessionPrefix.replace(/^:+/, "").replace(/:+$/, "");
  return sessionKey.includes(`:${normalizedPrefix}:`);
}

export function resolveTaskOsModelOverride(params: {
  config: ResolvedTaskOsBridgeConfig;
  context: Record<string, unknown>;
  logger: PluginLogger;
}): { providerOverride: string; modelOverride: string } | undefined {
  const sessionKey = readString(params.context.sessionKey);
  if (!isTaskOsSessionKey(sessionKey, params.config.sessionPrefix)) {
    return undefined;
  }
  const provider = readString(params.config.agentProvider);
  const model = readString(params.config.agentModel);
  if (!provider || !model) {
    params.logger.warn(
      `taskos-bridge model override skipped: missing agentProvider/agentModel for sessionKey=${sessionKey ?? "unknown"}`
    );
    return undefined;
  }
  return {
    providerOverride: provider,
    modelOverride: model
  };
}
