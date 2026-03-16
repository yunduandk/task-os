# Events (SSE + Outbox)

This system uses a DB outbox (`outbox_events`) as the canonical event log. First-party clients subscribe via SSE.

## Naming

- Use dot-separated, past-tense where appropriate.
- Format: `<aggregate>.<verb>` or `<aggregate>.<state>` (e.g. `changeset.proposed`, `approval.approved`).

## Minimal Event Set (M0)

- `changeset.proposed`
- `changeset.applied`
- `approval.created`
- `approval.approved`
- `approval.rejected`
- `task.created`
- `task.updated`
- `task.deleted`
- `task.restored`
- `task.hard_deleted`
- `task.instance.updated`
- `timeblock.created`
- `timeblock.updated`
- `timeblock.moved`
- `timeblock.deleted`
- `reminder.created`
- `reminder.canceled`
- `reminder.dead_letter`
- `notification.created`
- `notification.acked`
- `push.delivery.dead_letter`
- `agent_run.started`
- `agent_run.succeeded`
- `agent_run.rollback_proposed`

## Delivery

- Endpoint: `GET /events` (Server-Sent Events)
- Cursor feed: `GET /sync/feed` (JSON; same `outbox_events.id` cursor semantics)
- Auth: `Authorization: Bearer <token>` (also supports `?token=` for browser `EventSource`)
- Cursor:
  - Uses outbox auto-increment `id` as the SSE `id:` field.
  - Start position:
    - `?cursor=<id>` or
    - `Last-Event-ID: <id>` header
- Filtering: `?types=changeset.applied,approval.created`

## Local-First Convenience

- Batch push: `POST /sync/push`
  - Each entry becomes a ChangeSet proposal (idempotent by `entry.idempotency_key`).
  - Optionally auto-applies `ALLOW` changesets in the same request.

## Payload Shape

Each event emits `data:` as a JSON object. M0 payloads are pragmatic and may evolve; clients should rely on:

- `event` name (SSE `event:`)
- monotonic `id`
- `changeset_id` / `approval_id` / `task.id` when present
- `actor` envelope when present: `{ actorType, actorId, workspaceId, scopes }`

## Replay

Because `outbox_events` is stored durably, clients can reconnect using the last processed `id` to catch up.
