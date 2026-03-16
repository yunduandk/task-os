#!/bin/sh
set -eu

# Backfill critical columns for legacy databases.

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
PROJECT_NAME="${PROJECT_NAME:-task-os}"
POSTGRES_SERVICE="${POSTGRES_SERVICE:-postgres}"

echo "[db-compat] reconciling legacy schema..."

docker compose -f "$COMPOSE_FILE" -p "$PROJECT_NAME" exec -T "$POSTGRES_SERVICE" psql -U postgres -d task_os -v ON_ERROR_STOP=1 <<'SQL'
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "password_hash" text;
SQL

echo "[db-compat] reconcile done."
