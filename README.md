# Task OS (Agent-First)

This repo is a minimal, runnable baseline for the **M0 Agent-first core**:

- IAM via bearer tokens (human/agent/system/integration actors)
- All task/list writes go through `ChangeSet -> Policy -> (Approval) -> Apply`
- Audit log + outbox events
- SSE event stream (`GET /events`)
- Minimal Web UI (Lists + Approvals + Agent Runs)

## Docs (M0)

- `docs/events.md`
- `docs/errors.md`
- `docs/operations.md`
- `docs/agent-tools.md`
- `docs/caldav.md`

## Prereqs

- Node.js (repo tested with Node 22)
- pnpm
- Postgres (recommended via Docker)

## Quickstart (Local)

1. Start Postgres (Docker Desktop must be running):

```bash
cd "/Users/wmz/Desktop/ssh skills"
docker compose up -d
```

2. Migrate + seed:

```bash
cd "/Users/wmz/Desktop/ssh skills/apps/api"
cp .env.example .env
pnpm db:migrate
pnpm seed
```

Tokens are written to `apps/api/.dev.tokens.json`.

3. Run API:

```bash
cd "/Users/wmz/Desktop/ssh skills/apps/api"
pnpm dev
```

API docs: `http://localhost:8787/docs`
OpenAPI JSON: `http://localhost:8787/openapi.json`

4. Run Web:

```bash
cd "/Users/wmz/Desktop/ssh skills/apps/web"
pnpm dev
```

Open `http://localhost:5173`, paste the **human** token from `apps/api/.dev.tokens.json`.

## Notes

- SSE auth: browsers can't set headers on `EventSource`, so `/events` accepts `?token=` in addition to `Authorization: Bearer ...` (dev convenience).
- High-risk operations (delete, due/start change, list move, batch) default to `REQUIRE_APPROVAL`.
- RPC-ish endpoints use `/resource/:id/action` (e.g. `POST /changesets/:id/apply`, `POST /approvals/:id/approve`).
