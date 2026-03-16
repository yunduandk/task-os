-- P3: advanced approvals + workflow engine + webhooks + embeddings

-- Workspace-level approval settings (advanced approvals config)
CREATE TABLE IF NOT EXISTS "workspace_approval_settings" (
  "workspace_id" uuid PRIMARY KEY REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "approver_roles" jsonb NOT NULL DEFAULT '["admin","owner"]'::jsonb,
  "approver_user_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "allow_self_approve" boolean NOT NULL DEFAULT false,
  "default_ttl_minutes" integer,
  "default_sla_minutes" integer,
  "escalate_after_minutes" integer,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "workspace_approval_settings_workspace_idx"
  ON "workspace_approval_settings"("workspace_id");

-- Approval metadata for TTL/SLA/escalation.
ALTER TABLE "approvals"
  ADD COLUMN IF NOT EXISTS "expires_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "sla_due_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "escalate_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "escalated_at" timestamptz;

CREATE INDEX IF NOT EXISTS "approvals_expires_at_idx"
  ON "approvals"("workspace_id","decision","expires_at");

CREATE INDEX IF NOT EXISTS "approvals_escalate_at_idx"
  ON "approvals"("workspace_id","decision","escalate_at","escalated_at");

-- Workflow definitions (trigger + actions stored as JSON for MVP).
CREATE TABLE IF NOT EXISTS "workflows" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "enabled" boolean NOT NULL DEFAULT true,
  "trigger" jsonb NOT NULL,
  "actions" jsonb NOT NULL,
  "max_runs_per_hour" integer NOT NULL DEFAULT 60,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "workflows_workspace_idx"
  ON "workflows"("workspace_id","enabled","created_at");

CREATE TABLE IF NOT EXISTS "workflow_runs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "workflow_id" uuid NOT NULL REFERENCES "workflows"("id") ON DELETE CASCADE,
  "trigger_outbox_event_id" integer,
  "trigger_event_type" text,
  "status" text NOT NULL DEFAULT 'running',
  "created_changeset_id" uuid REFERENCES "changesets"("id") ON DELETE SET NULL,
  "created_agent_run_id" uuid REFERENCES "agent_runs"("id") ON DELETE SET NULL,
  "created_notification_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "error" text,
  "started_at" timestamptz NOT NULL DEFAULT now(),
  "finished_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "workflow_runs_workspace_idx"
  ON "workflow_runs"("workspace_id","started_at");

CREATE INDEX IF NOT EXISTS "workflow_runs_workflow_idx"
  ON "workflow_runs"("workspace_id","workflow_id","started_at");

CREATE UNIQUE INDEX IF NOT EXISTS "workflow_runs_trigger_uq"
  ON "workflow_runs"("workspace_id","workflow_id","trigger_outbox_event_id");

-- Webhook subscriptions + deliveries.
CREATE TABLE IF NOT EXISTS "webhook_subscriptions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "url" text NOT NULL,
  "secret" text NOT NULL,
  "event_types" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "enabled" boolean NOT NULL DEFAULT true,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "webhook_subscriptions_workspace_idx"
  ON "webhook_subscriptions"("workspace_id","enabled","created_at");

CREATE TABLE IF NOT EXISTS "webhook_deliveries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "subscription_id" uuid NOT NULL REFERENCES "webhook_subscriptions"("id") ON DELETE CASCADE,
  "outbox_event_id" integer,
  "event_type" text NOT NULL,
  "status" text NOT NULL DEFAULT 'pending',
  "attempts" integer NOT NULL DEFAULT 0,
  "next_attempt_at" timestamptz NOT NULL DEFAULT now(),
  "last_error" text,
  "response_status" integer,
  "response_body" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "webhook_deliveries_due_idx"
  ON "webhook_deliveries"("workspace_id","status","next_attempt_at");

CREATE INDEX IF NOT EXISTS "webhook_deliveries_sub_idx"
  ON "webhook_deliveries"("workspace_id","subscription_id","created_at");

CREATE UNIQUE INDEX IF NOT EXISTS "webhook_deliveries_dedupe_uq"
  ON "webhook_deliveries"("workspace_id","subscription_id","outbox_event_id");

-- Embeddings table (JSON vector for MVP, no pgvector dependency).
CREATE TABLE IF NOT EXISTS "embeddings" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "resource_type" text NOT NULL,
  "resource_id" uuid NOT NULL,
  "model" text NOT NULL DEFAULT 'fake-v1',
  "dims" integer NOT NULL DEFAULT 32,
  "vector" jsonb NOT NULL,
  "content_hash" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "embeddings_resource_uq"
  ON "embeddings"("workspace_id","resource_type","resource_id","model");

CREATE INDEX IF NOT EXISTS "embeddings_workspace_idx"
  ON "embeddings"("workspace_id","resource_type","updated_at");

