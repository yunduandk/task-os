#!/usr/bin/env node

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

function readStringEnv(name) {
  const value = process.env[name];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readBooleanEnv(name) {
  const value = readStringEnv(name);
  if (!value) return undefined;
  const normalized = value.toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "n", "off"].includes(normalized)) return false;
  return undefined;
}

function readNumberEnv(name) {
  const value = readStringEnv(name);
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function readCsvEnv(name) {
  const value = readStringEnv(name);
  if (!value) return undefined;
  const items = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function defaultAgentPaths(openclawHome, agentId) {
  if (agentId === "taskos-main") {
    return {
      workspace: path.join(openclawHome, "workspace-taskos-main"),
      name: "TaskOS Main Relay"
    };
  }
  return {
    workspace: path.join(openclawHome, `workspace-${agentId}`),
    name: `TaskOS Relay (${agentId})`
  };
}

function ensureObject(root, key) {
  if (!root[key] || typeof root[key] !== "object" || Array.isArray(root[key])) {
    root[key] = {};
  }
  return root[key];
}

function setDefault(target, key, value) {
  if (target[key] === undefined) {
    target[key] = value;
  }
}

function setWithEnv(target, key, envValue) {
  if (envValue !== undefined) {
    target[key] = envValue;
  }
}

async function main() {
  const openclawHome = readStringEnv("OPENCLAW_HOME") ?? path.join(os.homedir(), ".openclaw");
  const configPath = readStringEnv("OPENCLAW_CONFIG_PATH") ?? path.join(openclawHome, "openclaw.json");
  const backupPath = `${configPath}.bak.${Date.now()}`;

  const baseUrl = readStringEnv("TASKOS_BRIDGE_BASE_URL");
  const apiToken = readStringEnv("TASKOS_BRIDGE_API_TOKEN");
  const agentApiToken = readStringEnv("TASKOS_BRIDGE_AGENT_API_TOKEN");
  const eventsAuthToken = readStringEnv("TASKOS_BRIDGE_EVENTS_AUTH_TOKEN");
  const hookToken = readStringEnv("TASKOS_BRIDGE_HOOK_TOKEN") ?? readStringEnv("OPENCLAW_AGENT_HOOK_TOKEN");
  const hookUrl = readStringEnv("TASKOS_BRIDGE_OPENCLAW_AGENT_HOOK_URL");
  const defaultAgentId = readStringEnv("TASKOS_BRIDGE_DEFAULT_AGENT_ID") ?? "taskos-main";
  const openclawAgentName = readStringEnv("TASKOS_BRIDGE_OPENCLAW_AGENT_NAME");
  const sessionPrefix = readStringEnv("TASKOS_BRIDGE_SESSION_PREFIX");
  const agentProvider = readStringEnv("TASKOS_BRIDGE_AGENT_PROVIDER") ?? "claude-proxy";
  const agentModel = readStringEnv("TASKOS_BRIDGE_AGENT_MODEL") ?? "claude-sonnet-4-6";
  const eventsHeartbeatSeconds = readNumberEnv("TASKOS_BRIDGE_EVENTS_HEARTBEAT_SECONDS");
  const eventsStartCursor = readNumberEnv("TASKOS_BRIDGE_EVENTS_START_CURSOR");
  const compatibleProviders = readCsvEnv("TASKOS_BRIDGE_COMPATIBLE_PROVIDERS");
  const compatibleModelHints = readCsvEnv("TASKOS_BRIDGE_COMPATIBLE_MODEL_HINTS");
  const sourceAgentId = readStringEnv("TASKOS_BRIDGE_SOURCE_AGENT_ID");
  const groupId = readStringEnv("TASKOS_BRIDGE_GROUP_ID");
  const childAgentId = readStringEnv("TASKOS_BRIDGE_CHILD_AGENT_ID") ?? defaultAgentId;
  const childAgentName = readStringEnv("TASKOS_BRIDGE_CHILD_AGENT_NAME") ?? "TaskOS Main Relay";
  const channel = readStringEnv("TASKOS_BRIDGE_CHANNEL") ?? "feishu";

  const syncAgentOutcome = readBooleanEnv("TASKOS_BRIDGE_SYNC_AGENT_OUTCOME");
  const syncAssignmentDispatchState = readBooleanEnv("TASKOS_BRIDGE_SYNC_ASSIGNMENT_DISPATCH_STATE");
  const deliverAgentReply = readBooleanEnv("TASKOS_BRIDGE_DELIVER_AGENT_REPLY");
  const bridgeTaskCreated = readBooleanEnv("TASKOS_BRIDGE_BRIDGE_TASK_CREATED");
  const enforcePreflight = readBooleanEnv("TASKOS_BRIDGE_ENFORCE_TOOL_SCHEMA_PREFLIGHT");
  const dispatchUnassignedEvents = readBooleanEnv("TASKOS_BRIDGE_DISPATCH_UNASSIGNED_EVENTS");

  let root = {};
  try {
    root = JSON.parse(await fs.readFile(configPath, "utf8"));
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      root = {};
    } else {
      throw error;
    }
  }

  const before = JSON.stringify(root);

  const plugins = ensureObject(root, "plugins");
  const entries = ensureObject(plugins, "entries");
  const taskosBridgeEntry = ensureObject(entries, "taskos-bridge");
  taskosBridgeEntry.enabled = true;
  const cfg = ensureObject(taskosBridgeEntry, "config");

  setDefault(cfg, "eventsBridgeEnabled", true);
  setDefault(cfg, "eventsHeartbeatSeconds", 5);
  setDefault(cfg, "eventsStartCursor", 0);
  setDefault(cfg, "defaultAgentId", "taskos-main");
  setDefault(cfg, "openclawAgentName", "TaskOS");
  setDefault(cfg, "sessionPrefix", "taskos:");
  setDefault(cfg, "syncAssignmentDispatchState", true);
  setDefault(cfg, "dispatchUnassignedEvents", false);
  setDefault(cfg, "syncAgentOutcome", true);
  setDefault(cfg, "deliverAgentReply", false);
  setDefault(cfg, "bridgeTaskCreated", true);
  setDefault(cfg, "openclawAgentHookUrl", "http://127.0.0.1:18789/hooks/agent");
  setDefault(cfg, "agentProvider", "claude-proxy");
  setDefault(cfg, "agentModel", "claude-sonnet-4-6");
  setDefault(cfg, "compatibleToolSchemaProviders", ["claude-proxy", "anthropic", "claude"]);
  setDefault(cfg, "compatibleToolSchemaModelHints", ["claude", "sonnet", "opus"]);
  setDefault(cfg, "enforceToolSchemaPreflight", true);

  setWithEnv(cfg, "baseUrl", baseUrl);
  setWithEnv(cfg, "apiToken", apiToken);
  setWithEnv(cfg, "agentApiToken", agentApiToken);
  setWithEnv(cfg, "eventsAuthToken", eventsAuthToken);
  setWithEnv(cfg, "openclawAgentHookToken", hookToken);
  setWithEnv(cfg, "openclawAgentHookUrl", hookUrl);
  setWithEnv(cfg, "defaultAgentId", defaultAgentId);
  setWithEnv(cfg, "openclawAgentName", openclawAgentName);
  setWithEnv(cfg, "sessionPrefix", sessionPrefix);
  setWithEnv(cfg, "agentProvider", agentProvider);
  setWithEnv(cfg, "agentModel", agentModel);
  setWithEnv(cfg, "eventsHeartbeatSeconds", eventsHeartbeatSeconds);
  setWithEnv(cfg, "eventsStartCursor", eventsStartCursor);
  setWithEnv(cfg, "compatibleToolSchemaProviders", compatibleProviders);
  setWithEnv(cfg, "compatibleToolSchemaModelHints", compatibleModelHints);
  setWithEnv(cfg, "syncAgentOutcome", syncAgentOutcome);
  setWithEnv(cfg, "syncAssignmentDispatchState", syncAssignmentDispatchState);
  setWithEnv(cfg, "dispatchUnassignedEvents", dispatchUnassignedEvents);
  setWithEnv(cfg, "deliverAgentReply", deliverAgentReply);
  setWithEnv(cfg, "bridgeTaskCreated", bridgeTaskCreated);
  setWithEnv(cfg, "enforceToolSchemaPreflight", enforcePreflight);

  if (sourceAgentId && groupId) {
    cfg.subAgentBindings = [
      {
        sourceAgentId,
        childAgentId,
        childAgentName,
        channel,
        groupId
      }
    ];
  }

  const agentsRoot = ensureObject(root, "agents");
  if (!Array.isArray(agentsRoot.list)) {
    agentsRoot.list = [];
  }
  const agentList = agentsRoot.list;
  const existingAgent = agentList.find((agent) => agent && agent.id === defaultAgentId);
  const defaults = defaultAgentPaths(openclawHome, defaultAgentId);
  const modelRef = `${cfg.agentProvider}/${cfg.agentModel}`;
  if (existingAgent && typeof existingAgent === "object") {
    setDefault(existingAgent, "name", defaults.name);
    setDefault(existingAgent, "workspace", defaults.workspace);
    setDefault(existingAgent, "agentDir", path.join(openclawHome, "agents", defaultAgentId, "agent"));
    existingAgent.model = modelRef;
  } else {
    agentList.push({
      id: defaultAgentId,
      name: defaults.name,
      workspace: defaults.workspace,
      agentDir: path.join(openclawHome, "agents", defaultAgentId, "agent"),
      model: modelRef
    });
  }

  const after = JSON.stringify(root);
  if (after === before) {
    console.log(`[taskos-bridge] Config already up to date: ${configPath}`);
    return;
  }

  await fs.mkdir(path.dirname(configPath), { recursive: true });
  try {
    await fs.copyFile(configPath, backupPath);
    console.log(`[taskos-bridge] Backup written: ${backupPath}`);
  } catch (error) {
    if (!(error && typeof error === "object" && error.code === "ENOENT")) {
      throw error;
    }
  }
  await fs.writeFile(configPath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
  console.log(`[taskos-bridge] Reconciled config: ${configPath}`);
}

main().catch((error) => {
  console.error(`[taskos-bridge] reconcile failed: ${String(error)}`);
  process.exitCode = 1;
});
