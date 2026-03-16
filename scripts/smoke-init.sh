#!/bin/sh
set -eu

# Idempotent smoke initialization for a fresh database:
# create workspace -> members -> list -> task -> notification

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
PROJECT_NAME="${PROJECT_NAME:-task-os}"
POSTGRES_SERVICE="${POSTGRES_SERVICE:-postgres}"

echo "[smoke-init] starting..."

docker compose -f "$COMPOSE_FILE" -p "$PROJECT_NAME" exec -T "$POSTGRES_SERVICE" psql -U postgres -d task_os -v ON_ERROR_STOP=1 <<'SQL'
\set QUIET 1
\pset tuples_only on
\pset format unaligned

-- 1) workspace
WITH existing AS (
  SELECT id FROM workspaces WHERE name = 'Smoke Init Workspace' LIMIT 1
), inserted AS (
  INSERT INTO workspaces (name)
  SELECT 'Smoke Init Workspace'
  WHERE NOT EXISTS (SELECT 1 FROM existing)
  RETURNING id
)
SELECT id AS workspace_id FROM inserted
UNION ALL
SELECT id FROM existing
LIMIT 1;
\gset

-- 2) users (owner + member)
WITH existing AS (
  SELECT id FROM users WHERE email = 'smoke.owner+taskos@example.com' LIMIT 1
), inserted AS (
  INSERT INTO users (email, display_name, feishu_open_id)
  SELECT 'smoke.owner+taskos@example.com', 'Smoke Owner', 'ou_smoke_owner_taskos'
  WHERE NOT EXISTS (SELECT 1 FROM existing)
  RETURNING id
)
SELECT id AS owner_user_id FROM inserted
UNION ALL
SELECT id FROM existing
LIMIT 1;
\gset

WITH existing AS (
  SELECT id FROM users WHERE email = 'smoke.member+taskos@example.com' LIMIT 1
), inserted AS (
  INSERT INTO users (email, display_name, feishu_open_id)
  SELECT 'smoke.member+taskos@example.com', 'Smoke Member', 'ou_smoke_member_taskos'
  WHERE NOT EXISTS (SELECT 1 FROM existing)
  RETURNING id
)
SELECT id AS member_user_id FROM inserted
UNION ALL
SELECT id FROM existing
LIMIT 1;
\gset

-- 3) workspace members
INSERT INTO workspace_members (workspace_id, user_id, role)
SELECT :'workspace_id', :'owner_user_id', 'boss'
WHERE NOT EXISTS (
  SELECT 1 FROM workspace_members
  WHERE workspace_id = :'workspace_id' AND user_id = :'owner_user_id'
);

INSERT INTO workspace_members (workspace_id, user_id, role)
SELECT :'workspace_id', :'member_user_id', 'employee'
WHERE NOT EXISTS (
  SELECT 1 FROM workspace_members
  WHERE workspace_id = :'workspace_id' AND user_id = :'member_user_id'
);

-- 4) list
WITH existing AS (
  SELECT id FROM lists
  WHERE workspace_id = :'workspace_id' AND name = 'Smoke Init 区块'
  LIMIT 1
), inserted AS (
  INSERT INTO lists (workspace_id, name, sort_order)
  SELECT :'workspace_id', 'Smoke Init 区块', 0
  WHERE NOT EXISTS (SELECT 1 FROM existing)
  RETURNING id
)
SELECT id AS list_id FROM inserted
UNION ALL
SELECT id FROM existing
LIMIT 1;
\gset

-- 5) task
WITH existing AS (
  SELECT id FROM tasks
  WHERE workspace_id = :'workspace_id'
    AND title = 'Smoke Init Task'
    AND deleted_at IS NULL
  LIMIT 1
), inserted AS (
  INSERT INTO tasks (
    workspace_id, list_id, assignee_user_id, created_by, notify_user_id,
    title, description, status, priority, source_type
  )
  SELECT
    :'workspace_id', :'list_id', :'member_user_id', :'owner_user_id', :'owner_user_id',
    'Smoke Init Task',
    'Created by scripts/smoke-init.sh for deployment smoke check',
    'todo', 3, 'system'
  WHERE NOT EXISTS (SELECT 1 FROM existing)
  RETURNING id
)
SELECT id AS task_id FROM inserted
UNION ALL
SELECT id FROM existing
LIMIT 1;
\gset

-- 6) notification
INSERT INTO notifications (
  workspace_id, type, resource_type, resource_id, payload, status, dedupe_key
)
SELECT
  :'workspace_id',
  'reminder',
  'task',
  :'task_id',
  jsonb_build_object(
    'title', 'Smoke Init Notification',
    'message', 'Smoke initialization notification created successfully',
    'recipientUserId', :'owner_user_id'
  ),
  'pending',
  'smoke-init:notification:task'
WHERE NOT EXISTS (
  SELECT 1 FROM notifications
  WHERE workspace_id = :'workspace_id'
    AND dedupe_key = 'smoke-init:notification:task'
);

\echo smoke.workspace_id=:'workspace_id'
\echo smoke.owner_user_id=:'owner_user_id'
\echo smoke.member_user_id=:'member_user_id'
\echo smoke.list_id=:'list_id'
\echo smoke.task_id=:'task_id'
SELECT 'smoke.notification_count=' || count(*)
FROM notifications
WHERE workspace_id = :'workspace_id'
  AND dedupe_key = 'smoke-init:notification:task';
SQL

echo "[smoke-init] done."
