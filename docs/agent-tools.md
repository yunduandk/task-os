# Agent Tools (How An Agent Uses The API)

This is the minimal contract for an agent to safely mutate data.

## Flow

1. (Optional) Create an `AgentRun` for traceability.
2. Propose a `ChangeSet` (`dry_run` allowed).
3. If `ALLOW`, apply it.
4. If `REQUIRE_APPROVAL`, wait for approval (SSE) then apply.
5. If `DENY`, reduce scope/risk and repropose.

## Minimal Endpoints

- `POST /agent-runs`
- `POST /changesets:propose`
- `POST /changesets/:id/apply`
- `GET /events` (SSE)
- `POST /agent-runs/:id/rollback` (v0: proposes rollback changeset)

## Idempotency

- Always set `idempotency_key` for propose.
- Re-sending the same propose returns the same ChangeSet.
- Applying an already-applied ChangeSet is safe (idempotent).

## Example (curl)

```bash
TOKEN="..."
LIST_ID="..."

# 1) create agent run
RUN_ID=$(
  curl -sS -X POST http://localhost:8787/agent-runs \
    -H "Authorization: Bearer $TOKEN" \
    -H 'content-type: application/json' \
    -d '{"input_summary":"plan my day","plan":{"kind":"mvp"}}' \
  | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).agent_run.id)'
)

# 2) propose (link agent_run_id)
CS_ID=$(
  curl -sS -X POST http://localhost:8787/changesets:propose \
    -H "Authorization: Bearer $TOKEN" \
    -H 'content-type: application/json' \
    -d "{\"idempotency_key\":\"agent_${RUN_ID}\",\"agent_run_id\":\"${RUN_ID}\",\"operations\":[{\"type\":\"task.create\",\"task\":{\"listId\":\"${LIST_ID}\",\"title\":\"Agent created\"}}]}" \
  | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).changeset.id)'
)

# 3) apply
curl -sS -X POST http://localhost:8787/changesets/${CS_ID}/apply \
  -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{}'
```

