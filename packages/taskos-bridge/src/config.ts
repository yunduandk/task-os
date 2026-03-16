import type { ResolvedTaskOsBridgeConfig, TaskOsBridgeConfig } from "./types.js";

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function readPositiveNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return value > 0 ? value : undefined;
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const normalized = value
    .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
    .filter((entry) => entry.length > 0);
  return normalized.length > 0 ? normalized : undefined;
}

export function resolveBridgeConfig(raw: unknown): ResolvedTaskOsBridgeConfig {
  const cfg = (raw ?? {}) as TaskOsBridgeConfig;
  const baseUrl = readString(cfg.baseUrl) ?? "http://localhost:8787";
  const inboundPath = readString(cfg.inboundPath) ?? "/plugins/taskos-bridge/webhook/task-assigned";
  const openclawAgentHookUrl =
    readString(cfg.openclawAgentHookUrl) ?? "http://127.0.0.1:18789/hooks/agent";
  const acceptEventTypes = readStringArray(cfg.acceptEventTypes) ?? [];

  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    apiToken: readString(cfg.apiToken),
    agentApiToken: readString(cfg.agentApiToken),
    autoApply: readBoolean(cfg.autoApply, true),
    defaultListId: readString(cfg.defaultListId),
    sessionPrefix: readString(cfg.sessionPrefix) ?? "taskos:",
    syncAgentOutcome: readBoolean(cfg.syncAgentOutcome, false),
    inboundPath: inboundPath.startsWith("/") ? inboundPath : `/${inboundPath}`,
    inboundToken: readString(cfg.inboundToken),
    inboundSignatureSecret: readString(cfg.inboundSignatureSecret),
    inboundSignatureMaxSkewSeconds: readPositiveNumber(cfg.inboundSignatureMaxSkewSeconds) ?? 300,
    inboundMaxBodyBytes: readPositiveNumber(cfg.inboundMaxBodyBytes) ?? 262_144,
    inboundDedupeTtlSeconds: readPositiveNumber(cfg.inboundDedupeTtlSeconds) ?? 1_800,
    eventsBridgeEnabled: readBoolean(cfg.eventsBridgeEnabled, true),
    bridgeTaskCreated: readBoolean(cfg.bridgeTaskCreated, false),
    eventsHeartbeatSeconds: readPositiveNumber(cfg.eventsHeartbeatSeconds) ?? 5,
    eventsStartCursor: readPositiveNumber(cfg.eventsStartCursor) ?? 0,
    eventsAuthToken: readString(cfg.eventsAuthToken),
    openclawAgentHookUrl: openclawAgentHookUrl.replace(/\/+$/, ""),
    openclawAgentHookToken: readString(cfg.openclawAgentHookToken),
    openclawAgentName: readString(cfg.openclawAgentName) ?? "TaskOS",
    defaultAgentId: readString(cfg.defaultAgentId),
    acceptEventTypes,
    deliverAgentReply: readBoolean(cfg.deliverAgentReply, false),
    deliverChannel: readString(cfg.deliverChannel),
    deliverTo: readString(cfg.deliverTo),
    agentProvider: readString(cfg.agentProvider),
    agentModel: readString(cfg.agentModel),
    compatibleToolSchemaProviders: readStringArray(cfg.compatibleToolSchemaProviders) ?? ["anthropic", "claude"],
    compatibleToolSchemaModelHints: readStringArray(cfg.compatibleToolSchemaModelHints) ?? ["claude"],
    enforceToolSchemaPreflight: readBoolean(cfg.enforceToolSchemaPreflight, true),
    agentThinking: readString(cfg.agentThinking),
    agentTimeoutSeconds: readPositiveNumber(cfg.agentTimeoutSeconds),
    syncAssignmentDispatchState: readBoolean(cfg.syncAssignmentDispatchState, true),
    dispatchUnassignedEvents: readBoolean(cfg.dispatchUnassignedEvents, false)
  };
}

export function assertChangesetApiConfigured(config: ResolvedTaskOsBridgeConfig): void {
  if (!config.apiToken) {
    throw new Error("taskos-bridge missing config.apiToken for changeset operations");
  }
}

export function assertAgentApiConfigured(config: ResolvedTaskOsBridgeConfig): void {
  if (!config.agentApiToken) {
    throw new Error("taskos-bridge missing config.agentApiToken for agent update operations");
  }
}

export function assertInboundWebhookConfigured(config: ResolvedTaskOsBridgeConfig): void {
  if (!config.inboundToken) {
    throw new Error("taskos-bridge missing config.inboundToken for inbound assignment webhook");
  }
}

export function assertOpenClawHookConfigured(config: ResolvedTaskOsBridgeConfig): void {
  if (!config.openclawAgentHookToken) {
    throw new Error("taskos-bridge missing config.openclawAgentHookToken for agent dispatch");
  }
}
