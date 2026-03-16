#!/usr/bin/env node

import http from "node:http";
import https from "node:https";

const TASK_STATUS_ALIASES = new Map([
  ["todo", "todo"],
  ["pending", "todo"],
  ["open", "todo"],
  ["doing", "doing"],
  ["in_progress", "doing"],
  ["in-progress", "doing"],
  ["progress", "doing"],
  ["done", "done"],
  ["completed", "done"],
  ["complete", "done"],
  ["canceled", "canceled"],
  ["cancelled", "canceled"],
  ["cancel", "canceled"],
  ["draft", "draft"]
]);

const AGENT_STATE_ALIASES = new Map([
  ["pending", "pending"],
  ["in_progress", "in_progress"],
  ["in-progress", "in_progress"],
  ["doing", "in_progress"],
  ["waiting_human", "waiting_human"],
  ["waiting-human", "waiting_human"],
  ["human_review", "waiting_human"],
  ["review", "waiting_human"],
  ["completed", "completed"],
  ["complete", "completed"],
  ["done", "completed"],
  ["failed", "failed"],
  ["error", "failed"]
]);

const PRIORITY_ALIASES = new Map([
  ["none", 0],
  ["low", 1],
  ["medium", 2],
  ["high", 3],
  ["urgent", 4],
  ["p0", 4],
  ["p1", 3],
  ["p2", 2],
  ["p3", 1]
]);

function printHelp() {
  console.log(`Task OS CLI

Usage:
  pnpm taskos <group> <command> [options]
  node scripts/taskos-cli.mjs <group> <command> [options]

Config:
  TASK_OS_BASE_URL     API base URL, default http://127.0.0.1:8787
  TASK_OS_TOKEN        Human/integration token for read + changeset writes
  TASK_OS_AGENT_TOKEN  Agent token for /agent/tasks/* commands

Groups:
  task        Create, query, update, status move, block/unblock, assign agent
  agent-task  Read and update agent assignment state
  changeset   Inspect/apply an existing changeset
  help        Show help

Task commands:
  task list [--status todo|doing|done|canceled|draft] [--list-id UUID] [--q TEXT] [--limit 50]
  task get --id UUID
  task deps --id UUID
  task create --title TEXT [--description TEXT] [--list-id UUID] [--status todo] [--priority medium]
              [--tag foo --tag bar | --tags foo,bar] [--start-at ISO] [--due-at ISO]
              [--estimate 30] [--source-type human|agent|integration|system] [--source-ref TEXT]
              [--rrule RRULE] [--rrule-tzid Asia/Shanghai] [--parent-task-id UUID]
              [--agent-id UUID --assignment-type solo|collaborative] [--assignee-user-id UUID|me]
              [--notify-user-id UUID|me|null] [--dry-run] [--json]
  task update --id UUID [--title TEXT] [--description TEXT] [--status doing] [--priority high]
              [--tags foo,bar] [--start-at ISO|null] [--due-at ISO|null] [--estimate 45|null]
              [--parent-task-id UUID|null] [--rrule RRULE|null] [--rrule-tzid Asia/Shanghai|null]
              [--notify-user-id UUID|me|null]
              [--expected-version N] [--dry-run] [--json]
  task status --id UUID --to todo|doing|done|canceled|draft
  task mark --id UUID --as completed|in_progress|blocked|unblocked|todo|draft|canceled [--by BLOCKER_TASK_ID]
  task block --id BLOCKED_TASK_ID --by BLOCKER_TASK_ID
  task unblock --id BLOCKED_TASK_ID --by BLOCKER_TASK_ID
  task assign-agent --id UUID --agent-id UUID
  task unassign-agent --id UUID
  task delete --id UUID [--hard] [--expected-version N]
  task restore --id UUID [--expected-version N]

Agent-task commands:
  agent-task list [--state pending|in_progress|waiting_human|completed|failed|all] [--assignment-type solo|collaborative|review|all]
  agent-task accept --id TASK_ID
  agent-task update --id TASK_ID [--state in_progress|waiting_human|completed|failed] [--notes TEXT]
  agent-task feedback --id TASK_ID --message TEXT [--request-changes]

Changeset commands:
  changeset get --id CHANGESET_ID
  changeset apply --id CHANGESET_ID

Status model:
  task.status        = todo | doing | done | canceled | draft
  blocked/unblocked  = dependency relation, not a direct task.status
  agent-task.state   = pending | in_progress | waiting_human | completed | failed

Examples:
  pnpm taskos task create --title "告诉王牧之该吃饭了" --priority high --due-at 2026-03-09T18:30:00+08:00 --assignee-user-id <USER_ID>
  pnpm taskos task mark --id <TASK_ID> --as completed
  pnpm taskos task mark --id <TASK_ID> --as in_progress
  pnpm taskos task mark --id <TASK_ID> --as blocked --by <BLOCKER_TASK_ID>
  pnpm taskos agent-task update --id <TASK_ID> --state waiting_human --notes "需要人工确认收件人权限"
`);
}

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

function parseArgs(argv) {
  const positionals = [];
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const key = token.slice(2);
    if (key === "json" || key === "dry-run" || key === "apply" || key === "hard" || key === "request-changes" || key === "include-deleted" || key === "only-deleted") {
      options[toCamel(key)] = true;
      continue;
    }
    if (key === "no-apply") {
      options.apply = false;
      continue;
    }
    const next = argv[i + 1];
    if (next == null || next.startsWith("--")) {
      fail(`Missing value for --${key}`);
    }
    i += 1;
    const camelKey = toCamel(key);
    if (camelKey === "tag") {
      if (!Array.isArray(options.tag)) options.tag = [];
      options.tag.push(next);
    } else if (camelKey === "query") {
      if (!Array.isArray(options.query)) options.query = [];
      options.query.push(next);
    } else {
      options[camelKey] = next;
    }
  }
  return { positionals, options };
}

function toCamel(input) {
  return input.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function baseUrl(options) {
  return String(options.baseUrl || process.env.TASK_OS_BASE_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
}

function humanToken(options) {
  return options.token || process.env.TASK_OS_TOKEN || "";
}

function agentToken(options) {
  return options.agentToken || process.env.TASK_OS_AGENT_TOKEN || "";
}

function authHeaders(token) {
  if (!token) {
    fail("Missing token. Set TASK_OS_TOKEN or pass --token.");
  }
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json"
  };
}

function agentAuthHeaders(token) {
  if (!token) {
    fail("Missing agent token. Set TASK_OS_AGENT_TOKEN or pass --agent-token.");
  }
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json"
  };
}

async function requestJson({ method = "GET", url, headers = {}, body }) {
  const target = new URL(url);
  const transport = target.protocol === "https:" ? https : http;
  const payloadText = body == null ? null : JSON.stringify(body);

  const response = await new Promise((resolve, reject) => {
    const req = transport.request(target, {
      method,
      headers: {
        ...headers,
        ...(payloadText == null ? {} : { "Content-Length": Buffer.byteLength(payloadText) })
      }
    }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        raw += chunk;
      });
      res.on("end", () => {
        resolve({ statusCode: res.statusCode || 0, bodyText: raw });
      });
    });
    req.on("error", reject);
    if (payloadText != null) req.write(payloadText);
    req.end();
  });

  const text = response.bodyText;
  let payload = null;
  if (text.trim()) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    const suffix = typeof payload === "string" ? payload : JSON.stringify(payload);
    throw new Error(`${method} ${url} failed: ${response.statusCode}${suffix ? ` ${suffix}` : ""}`);
  }
  return payload;
}

function normalizeTaskStatus(value) {
  const normalized = TASK_STATUS_ALIASES.get(String(value || "").trim().toLowerCase());
  if (!normalized) {
    fail(`Unsupported task status: ${value}`);
  }
  return normalized;
}

function normalizeAgentState(value) {
  const normalized = AGENT_STATE_ALIASES.get(String(value || "").trim().toLowerCase());
  if (!normalized) {
    fail(`Unsupported agent-task state: ${value}`);
  }
  return normalized;
}

function parsePriority(value) {
  if (value == null || value === "") return undefined;
  const raw = String(value).trim().toLowerCase();
  if (PRIORITY_ALIASES.has(raw)) return PRIORITY_ALIASES.get(raw);
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) {
    fail(`Invalid priority: ${value}. Use integer or none|low|medium|high|urgent.`);
  }
  return parsed;
}

function parseNullable(value) {
  if (value == null) return undefined;
  const raw = String(value).trim();
  if (raw === "null") return null;
  return raw;
}

function parseNullableInt(value) {
  const parsed = parseNullable(value);
  if (parsed === undefined || parsed === null) return parsed;
  const num = Number(parsed);
  if (!Number.isInteger(num)) fail(`Expected integer, got: ${value}`);
  return num;
}

function parseOptionalInt(value, field) {
  if (value == null) return undefined;
  const num = Number(value);
  if (!Number.isInteger(num)) fail(`Expected integer for ${field}, got: ${value}`);
  return num;
}

function parseTags(options) {
  const values = [];
  if (Array.isArray(options.tag)) values.push(...options.tag);
  if (options.tags) values.push(...String(options.tags).split(","));
  const tags = values.map((v) => String(v).trim()).filter(Boolean);
  return tags.length ? tags : undefined;
}

function getRequired(options, key, label = key) {
  if (options[key] == null || String(options[key]).trim() === "") {
    fail(`Missing required option --${label.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`);
  }
  return String(options[key]).trim();
}

function resolveApply(options) {
  return options.dryRun ? false : options.apply !== false;
}

function idempotencyKey(prefix, explicit) {
  if (explicit) return explicit;
  return `${prefix}:${Date.now()}`;
}

async function proposeAndMaybeApply({ options, operations, idempotency, agentRunId }) {
  const url = `${baseUrl(options)}/changesets:propose`;
  const proposed = await requestJson({
    method: "POST",
    url,
    headers: authHeaders(humanToken(options)),
    body: {
      idempotency_key: idempotency,
      agent_run_id: agentRunId,
      operations
    }
  });
  const cs = proposed?.changeset;
  const shouldApply = resolveApply(options);
  if (!shouldApply) {
    return { proposed, applied: null, autoApplied: false };
  }
  if (!cs?.id) {
    fail("Missing changeset.id in propose response");
  }
  if (cs.policyDecision !== "ALLOW") {
    return { proposed, applied: null, autoApplied: false };
  }
  const applied = await requestJson({
    method: "POST",
    url: `${baseUrl(options)}/changesets/${encodeURIComponent(cs.id)}/apply`,
    headers: authHeaders(humanToken(options)),
    body: {}
  });
  return { proposed, applied, autoApplied: true };
}

async function findCreatedTaskByChangeset(options, changesetId) {
  if (!changesetId) return { taskId: null, task: null };
  const params = new URLSearchParams({
    changeset_id: changesetId,
    event_type: "task.created",
    resource_type: "task",
    limit: "5"
  });
  const audit = await requestJson({
    url: `${baseUrl(options)}/audit-events?${params.toString()}`,
    headers: authHeaders(humanToken(options))
  });
  const events = Array.isArray(audit?.audit_events) ? audit.audit_events : [];
  const created = events.find((event) => event?.resourceId);
  const taskId = created?.resourceId || null;
  if (!taskId) return { taskId: null, task: null };
  const payload = await requestJson({
    url: `${baseUrl(options)}/tasks/${encodeURIComponent(taskId)}`,
    headers: authHeaders(humanToken(options))
  });
  return { taskId, task: payload?.task ?? payload };
}

function printResult(value, options) {
  if (options.json) {
    console.log(JSON.stringify(value, null, 2));
    return;
  }
  console.log(JSON.stringify(value, null, 2));
}

async function taskList(options) {
  const params = new URLSearchParams();
  const pass = ["listId", "q", "limit", "cursor"];
  for (const key of pass) {
    if (options[key] != null) params.set(key === "listId" ? "list_id" : key, String(options[key]));
  }
  if (options.status != null) params.set("status", normalizeTaskStatus(options.status));
  if (options.includeDeleted) params.set("include_deleted", "true");
  if (options.onlyDeleted) params.set("only_deleted", "true");
  if (options.dueFrom) params.set("due_from", String(options.dueFrom));
  if (options.dueTo) params.set("due_to", String(options.dueTo));
  const payload = await requestJson({
    url: `${baseUrl(options)}/tasks${params.toString() ? `?${params.toString()}` : ""}`,
    headers: authHeaders(humanToken(options))
  });
  printResult(payload, options);
}

async function taskGet(options) {
  const id = getRequired(options, "id");
  const payload = await requestJson({
    url: `${baseUrl(options)}/tasks/${encodeURIComponent(id)}`,
    headers: authHeaders(humanToken(options))
  });
  printResult(payload, options);
}

async function taskDeps(options) {
  const id = getRequired(options, "id");
  const payload = await requestJson({
    url: `${baseUrl(options)}/tasks/${encodeURIComponent(id)}/dependencies`,
    headers: authHeaders(humanToken(options))
  });
  printResult(payload, options);
}

async function taskCreate(options) {
  const title = getRequired(options, "title");
  const assigneeUserId = parseNullable(options.assigneeUserId);
  const notifyUserId = options.notifyUserId != null ? parseNullable(options.notifyUserId) : "me";
  if (options.agentId && assigneeUserId) {
    fail("Use either --agent-id or --assignee-user-id, not both.");
  }
  const operation = {
    type: "task.create",
    task: {
      title,
      listId: parseNullable(options.listId),
      description: options.description,
      status: options.status ? normalizeTaskStatus(options.status) : undefined,
      priority: parsePriority(options.priority),
      tags: parseTags(options),
      sourceType: options.sourceType,
      sourceRef: options.sourceRef,
      rrule: parseNullable(options.rrule),
      rruleTzid: parseNullable(options.rruleTzid),
      startAt: parseNullable(options.startAt),
      dueAt: parseNullable(options.dueAt),
      estimatedMinutes: parseNullableInt(options.estimate),
      parentTaskId: parseNullable(options.parentTaskId),
      assigneeUserId,
      notifyUserId,
      agentAssignment: options.agentId
        ? {
            agentId: options.agentId,
            assignmentType: options.assignmentType || "solo"
          }
        : undefined
    }
  };
  const result = await proposeAndMaybeApply({
    options,
    operations: [operation],
    idempotency: idempotencyKey("task:create", options.idempotencyKey)
  });
  const appliedChangesetId = result?.applied?.changeset?.id || null;
  if (result?.autoApplied && appliedChangesetId) {
    const created = await findCreatedTaskByChangeset(options, appliedChangesetId);
    result.taskId = created.taskId;
    result.task = created.task;
  } else {
    result.taskId = null;
    result.task = null;
  }
  printResult(result, options);
}

function buildTaskPatch(options) {
  const patch = {};
  if (options.title != null) patch.title = options.title;
  if (options.description != null) patch.description = options.description;
  if (options.status != null) patch.status = normalizeTaskStatus(options.status);
  if (options.priority != null) patch.priority = parsePriority(options.priority);
  const tags = parseTags(options);
  if (tags) patch.tags = tags;
  if (options.startAt != null) patch.startAt = parseNullable(options.startAt);
  if (options.dueAt != null) patch.dueAt = parseNullable(options.dueAt);
  if (options.estimate != null) patch.estimatedMinutes = parseNullableInt(options.estimate);
  if (options.parentTaskId != null) patch.parentTaskId = parseNullable(options.parentTaskId);
  if (options.rrule != null) patch.rrule = parseNullable(options.rrule);
  if (options.rruleTzid != null) patch.rruleTzid = parseNullable(options.rruleTzid);
  if (options.listId != null) patch.listId = parseNullable(options.listId);
  if (options.agentId != null) patch.assigneeAgentId = parseNullable(options.agentId);
  if (options.notifyUserId != null) patch.notifyUserId = parseNullable(options.notifyUserId);
  if (Object.keys(patch).length === 0) {
    fail("task update patch is empty");
  }
  return patch;
}

async function taskUpdate(options) {
  const id = getRequired(options, "id");
  const operation = {
    type: "task.update",
    taskId: id,
    patch: buildTaskPatch(options),
    expectedVersion: parseOptionalInt(options.expectedVersion, "expectedVersion")
  };
  const result = await proposeAndMaybeApply({
    options,
    operations: [operation],
    idempotency: idempotencyKey(`task:update:${id}`, options.idempotencyKey)
  });
  printResult(result, options);
}

async function taskStatus(options) {
  options.status = normalizeTaskStatus(getRequired(options, "to"));
  return taskUpdate(options);
}

async function taskMark(options) {
  const action = String(getRequired(options, "as")).trim().toLowerCase();
  if (action === "blocked" || action === "block") {
    return taskBlock(options);
  }
  if (action === "unblocked" || action === "unblock") {
    return taskUnblock(options);
  }
  options.to = action;
  return taskStatus(options);
}

async function taskBlock(options) {
  const blockedTaskId = getRequired(options, "id");
  const blockerTaskId = getRequired(options, "by");
  const result = await proposeAndMaybeApply({
    options,
    operations: [{ type: "task.dependency.add", blockerTaskId, blockedTaskId }],
    idempotency: idempotencyKey(`task:block:${blockerTaskId}:${blockedTaskId}`, options.idempotencyKey)
  });
  printResult(result, options);
}

async function taskUnblock(options) {
  const blockedTaskId = getRequired(options, "id");
  const blockerTaskId = getRequired(options, "by");
  const result = await proposeAndMaybeApply({
    options,
    operations: [{ type: "task.dependency.remove", blockerTaskId, blockedTaskId }],
    idempotency: idempotencyKey(`task:unblock:${blockerTaskId}:${blockedTaskId}`, options.idempotencyKey)
  });
  printResult(result, options);
}

async function taskAssignAgent(options) {
  options.agentId = getRequired(options, "agentId", "agent-id");
  return taskUpdate(options);
}

async function taskUnassignAgent(options) {
  options.agentId = "null";
  return taskUpdate(options);
}

async function taskDelete(options) {
  const id = getRequired(options, "id");
  const operation = {
    type: options.hard ? "task.hard_delete" : "task.soft_delete",
    taskId: id,
    expectedVersion: parseOptionalInt(options.expectedVersion, "expectedVersion")
  };
  const result = await proposeAndMaybeApply({
    options,
    operations: [operation],
    idempotency: idempotencyKey(`task:delete:${id}:${operation.type}`, options.idempotencyKey)
  });
  printResult(result, options);
}

async function taskRestore(options) {
  const id = getRequired(options, "id");
  const operation = {
    type: "task.restore",
    taskId: id,
    expectedVersion: parseOptionalInt(options.expectedVersion, "expectedVersion")
  };
  const result = await proposeAndMaybeApply({
    options,
    operations: [operation],
    idempotency: idempotencyKey(`task:restore:${id}`, options.idempotencyKey)
  });
  printResult(result, options);
}

async function agentTaskList(options) {
  const params = new URLSearchParams();
  if (options.state) {
    const rawState = String(options.state).trim().toLowerCase();
    params.set("state", rawState === "all" ? "all" : normalizeAgentState(options.state));
  }
  if (options.assignmentType) params.set("assignment_type", String(options.assignmentType));
  if (options.limit) params.set("limit", String(options.limit));
  const payload = await requestJson({
    url: `${baseUrl(options)}/agent/tasks${params.toString() ? `?${params.toString()}` : ""}`,
    headers: agentAuthHeaders(agentToken(options))
  });
  printResult(payload, options);
}

async function agentTaskAccept(options) {
  const id = getRequired(options, "id");
  const payload = await requestJson({
    method: "POST",
    url: `${baseUrl(options)}/agent/tasks/${encodeURIComponent(id)}/accept`,
    headers: agentAuthHeaders(agentToken(options)),
    body: {}
  });
  printResult(payload, options);
}

async function agentTaskUpdate(options) {
  const id = getRequired(options, "id");
  const body = {};
  if (options.state != null) body.state = normalizeAgentState(options.state);
  if (options.notes != null) body.notes = options.notes;
  if (Object.keys(body).length === 0) fail("agent-task update requires --state and/or --notes");
  const payload = await requestJson({
    method: "POST",
    url: `${baseUrl(options)}/agent/tasks/${encodeURIComponent(id)}/update`,
    headers: agentAuthHeaders(agentToken(options)),
    body
  });
  printResult(payload, options);
}

async function agentTaskFeedback(options) {
  const id = getRequired(options, "id");
  const message = getRequired(options, "message");
  const payload = await requestJson({
    method: "POST",
    url: `${baseUrl(options)}/agent/tasks/${encodeURIComponent(id)}/feedback`,
    headers: agentAuthHeaders(agentToken(options)),
    body: {
      message,
      requestChanges: Boolean(options.requestChanges)
    }
  });
  printResult(payload, options);
}

async function changesetGet(options) {
  const id = getRequired(options, "id");
  const payload = await requestJson({
    url: `${baseUrl(options)}/changesets/${encodeURIComponent(id)}`,
    headers: authHeaders(humanToken(options))
  });
  printResult(payload, options);
}

async function changesetApply(options) {
  const id = getRequired(options, "id");
  const payload = await requestJson({
    method: "POST",
    url: `${baseUrl(options)}/changesets/${encodeURIComponent(id)}/apply`,
    headers: authHeaders(humanToken(options)),
    body: {}
  });
  printResult(payload, options);
}

const COMMANDS = {
  task: {
    list: taskList,
    get: taskGet,
    deps: taskDeps,
    create: taskCreate,
    update: taskUpdate,
    status: taskStatus,
    mark: taskMark,
    block: taskBlock,
    unblock: taskUnblock,
    assignAgent: taskAssignAgent,
    unassignAgent: taskUnassignAgent,
    delete: taskDelete,
    restore: taskRestore
  },
  agentTask: {
    list: agentTaskList,
    accept: agentTaskAccept,
    update: agentTaskUpdate,
    feedback: agentTaskFeedback
  },
  changeset: {
    get: changesetGet,
    apply: changesetApply
  }
};

async function main() {
  const { positionals, options } = parseArgs(process.argv.slice(2));
  if (positionals.length === 0 || positionals[0] === "help" || positionals[0] === "--help" || positionals[0] === "-h") {
    printHelp();
    return;
  }

  const groupRaw = positionals[0];
  const commandRaw = positionals[1] || "help";
  const group = toCamel(groupRaw);
  const command = toCamel(commandRaw);

  const groupMap = COMMANDS[group];
  const handler = groupMap?.[command];
  if (!handler) {
    printHelp();
    fail(`Unknown command: ${groupRaw} ${commandRaw}`);
  }

  try {
    await handler(options);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

main();
