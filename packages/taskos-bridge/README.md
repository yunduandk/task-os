# taskos-bridge (skeleton)

`taskos-bridge` is an OpenClaw plugin skeleton for two-way integration with Task OS.

## What this skeleton includes

- Optional tool `taskos_task_create` to create tasks via `POST /changesets:propose`
- Optional tool `taskos_task_update` to update tasks via `POST /changesets:propose`
- Auto-apply support when `policyDecision === "ALLOW"`
- `agent_end` hook placeholder to sync result back to `POST /agent/tasks/:taskId/update`
- Health route: `GET /plugins/taskos-bridge/health`
- Inbound assignment webhook: `POST /plugins/taskos-bridge/webhook/task-assigned`
  - validates inbound token
  - optional HMAC verification via `X-TaskOS-Signature`
  - maps Task OS payload into OpenClaw `/hooks/agent` request
  - optional Task OS task state sync to `in_progress`
- Outbound events bridge: OpenClaw plugin actively connects to `GET /events` on Task OS
  - listens `task.assigned`
  - optional `task.created` bridge via `bridgeTaskCreated: true` (for auto-routing new tasks to `defaultAgentId`)
  - heartbeat/reconnect interval controlled by `eventsHeartbeatSeconds`
- TaskOS webhook transform template: `templates/taskos-assigned.transform.ts`

## Directory

- `openclaw.plugin.json`: plugin manifest + config schema
- `src/index.ts`: plugin registration entry
- `src/tools/*`: Task OS mutation tools
- `src/hooks/*`: hook handlers
- `src/webhooks/*`: inbound webhook handlers
- `src/taskos-client.ts`: Task OS API client
- `templates/taskos-assigned.transform.ts`: mapping transform example

## Local build

```bash
pnpm -C packages/taskos-bridge build
```

## Install into OpenClaw

From your OpenClaw environment:

```bash
openclaw plugins install /Users/wmz/Desktop/ssh\ skills/packages/taskos-bridge
openclaw plugins enable taskos-bridge
```

## One-click config reconcile (post-upgrade recovery)

Run this script to backfill/repair `~/.openclaw/openclaw.json` after upgrade/reinstall:

```bash
node /path/to/taskos-bridge/scripts/reconcile-openclaw-config.mjs
```

Or from package root:

```bash
pnpm reconcile:config
```

Common overrides:

```bash
TASKOS_BRIDGE_BASE_URL=http://task.aipr.online \
TASKOS_BRIDGE_AGENT_API_TOKEN=*** \
TASKOS_BRIDGE_OPENCLAW_AGENT_HOOK_TOKEN=*** \
TASKOS_BRIDGE_DEFAULT_AGENT_ID=taskos-main \
node ./scripts/reconcile-openclaw-config.mjs
```

## Example plugin config

```json5
{
  plugins: {
    entries: {
      "taskos-bridge": {
        enabled: true,
        config: {
          baseUrl: "http://localhost:8787",
          apiToken: "<TASK_OS_WRITE_TOKEN>",
          agentApiToken: "<TASK_OS_AGENT_TOKEN>",
          autoApply: true,
          defaultListId: "<LIST_UUID>",
          sessionPrefix: "taskos:",
          syncAgentOutcome: true,
          inboundPath: "/plugins/taskos-bridge/webhook/task-assigned",
          inboundToken: "<TASK_OS_TO_PLUGIN_TOKEN>",
          inboundSignatureSecret: "<TASK_OS_SIGNING_SECRET>",
          inboundSignatureMaxSkewSeconds: 300,
          eventsBridgeEnabled: true,
          bridgeTaskCreated: false,
          eventsHeartbeatSeconds: 5,
          eventsStartCursor: 0,
          eventsAuthToken: "<TASK_OS_EVENTS_TOKEN>",
          openclawAgentHookUrl: "http://127.0.0.1:18789/hooks/agent",
          openclawAgentHookToken: "<OPENCLAW_HOOK_TOKEN>",
          openclawAgentName: "TaskOS",
          defaultAgentId: "main",
          acceptEventTypes: ["task.assigned", "task.agent_assigned"],
          deliverAgentReply: false,
          syncAssignmentDispatchState: true
        }
      }
    }
  }
}
```

If `syncAgentOutcome=true`, bridge will forward a deterministic `sessionKey` (`<sessionPrefix>assignment:<taskId>`) to `/hooks/agent`.  
In OpenClaw hooks config, enable request session keys and allow that prefix:

```json5
{
  hooks: {
    allowRequestSessionKey: true,
    allowedSessionKeyPrefixes: ["taskos:"]
  }
}
```

## Example hook mapping (TaskOS -> OpenClaw)

```json5
{
  hooks: {
    enabled: true,
    token: "<OPENCLAW_HOOK_TOKEN>",
    mappings: [
      {
        match: { path: "taskos" },
        action: "agent",
        transform: { module: "taskos-assigned.transform.ts" }
      }
    ]
  }
}
```

Use `templates/taskos-assigned.transform.ts` as a starting point for your transform module.

## Optional signature verification

If `inboundSignatureSecret` is configured, webhook requests must include:

- `X-TaskOS-Timestamp` (ISO time, e.g. `2026-03-03T12:34:56.000Z`)
- `X-TaskOS-Signature: sha256=<hex>`

Signature input:

```text
<timestamp>.<raw_request_body>
```

## Outbound events bridge (recommended for private-network OpenClaw)

If OpenClaw cannot be reached from Task OS (no inbound access), enable:

- `eventsBridgeEnabled: true`
- `bridgeTaskCreated: true` (optional; if you want `task.created` to trigger OpenClaw dispatch)
- `eventsHeartbeatSeconds: 5` (or your heartbeat interval)

The plugin will keep an outbound SSE connection to:

```text
GET <baseUrl>/events?types=task.assigned[,task.created]&cursor=<eventsStartCursor>
```

Auth token priority for `/events`:

1. `eventsAuthToken`
2. `agentApiToken`
3. `apiToken`

## Inbound webhook payload example (Task OS -> taskos-bridge)

```bash
TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
BODY='{
  "eventType": "task.assigned",
  "eventId": "evt_123",
  "data": {
    "taskId": "task_001",
    "task": {
      "id": "task_001",
      "title": "修复登录回归",
      "description": "检查最近发布导致的 401 问题",
      "priority": 2,
      "status": "todo"
    },
    "assigneeAgentId": "main",
    "assignmentType": "solo"
  }
}'
SIG="$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac '<TASK_OS_SIGNING_SECRET>' -hex | sed 's/^.* //')"

curl -X POST http://127.0.0.1:18789/plugins/taskos-bridge/webhook/task-assigned \
  -H 'Authorization: Bearer <TASK_OS_TO_PLUGIN_TOKEN>' \
  -H "X-TaskOS-Timestamp: $TS" \
  -H "X-TaskOS-Signature: sha256=$SIG" \
  -H 'Content-Type: application/json' \
  -d "$BODY"
```
