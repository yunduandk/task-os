-- Formal release additions: audit settings, email notifications, comment mentions

-- Audit log retention settings per workspace
CREATE TABLE IF NOT EXISTS "workspace_audit_settings" (
  "workspace_id" uuid PRIMARY KEY REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "retention_days" integer NOT NULL DEFAULT 90,
  "auto_delete_enabled" boolean NOT NULL DEFAULT true,
  "last_cleanup_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "workspace_audit_settings_workspace_idx"
  ON "workspace_audit_settings"("workspace_id");

-- Comment mentions for @mention tracking and notifications
CREATE TABLE IF NOT EXISTS "comment_mentions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "comment_id" uuid NOT NULL REFERENCES "task_comments"("id") ON DELETE CASCADE,
  "task_id" uuid NOT NULL REFERENCES "tasks"("id") ON DELETE CASCADE,
  "mentioned_user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "notified_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "comment_mentions_comment_idx" ON "comment_mentions"("comment_id");
CREATE INDEX IF NOT EXISTS "comment_mentions_user_idx" ON "comment_mentions"("mentioned_user_id","created_at");
CREATE UNIQUE INDEX IF NOT EXISTS "comment_mentions_uq" ON "comment_mentions"("comment_id","mentioned_user_id");

-- SMTP configuration for email notifications
CREATE TABLE IF NOT EXISTS "smtp_settings" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "host" text NOT NULL,
  "port" integer NOT NULL DEFAULT 587,
  "secure" boolean NOT NULL DEFAULT false,
  "username" text,
  "password" text,
  "from_address" text NOT NULL,
  "from_name" text,
  "enabled" boolean NOT NULL DEFAULT true,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "smtp_settings_workspace_uq" ON "smtp_settings"("workspace_id");

-- Email delivery tracking
CREATE TABLE IF NOT EXISTS "email_deliveries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "notification_id" uuid NOT NULL REFERENCES "notifications"("id") ON DELETE CASCADE,
  "to_address" text NOT NULL,
  "subject" text NOT NULL,
  "body_text" text,
  "body_html" text,
  "status" text NOT NULL DEFAULT 'pending',
  "attempts" integer NOT NULL DEFAULT 0,
  "last_error" text,
  "next_attempt_at" timestamp with time zone NOT NULL DEFAULT now(),
  "sent_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "email_deliveries_uq" ON "email_deliveries"("workspace_id","notification_id","to_address");
CREATE INDEX IF NOT EXISTS "email_deliveries_status_idx" ON "email_deliveries"("workspace_id","status","created_at");
CREATE INDEX IF NOT EXISTS "email_deliveries_retry_idx" ON "email_deliveries"("workspace_id","status","next_attempt_at");

-- SLA breach tracking for approvals
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "sla_breached" boolean NOT NULL DEFAULT false;

-- Per-event-type notification preferences
ALTER TABLE "user_notification_settings" ADD COLUMN IF NOT EXISTS "event_type_preferences" jsonb DEFAULT '{}'::jsonb;

