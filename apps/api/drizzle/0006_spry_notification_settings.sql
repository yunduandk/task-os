CREATE TABLE IF NOT EXISTS "workspace_notification_settings" (
	"workspace_id" uuid PRIMARY KEY NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"reminders_enabled" boolean NOT NULL DEFAULT true,
	"approvals_enabled" boolean NOT NULL DEFAULT true,
	"agent_failures_enabled" boolean NOT NULL DEFAULT true,
	"sync_failures_enabled" boolean NOT NULL DEFAULT true,
	"dnd_enabled" boolean NOT NULL DEFAULT false,
	"dnd_start_min" integer,
	"dnd_end_min" integer,
	"tzid" text,
	"created_at" timestamp with time zone NOT NULL DEFAULT now(),
	"updated_at" timestamp with time zone NOT NULL DEFAULT now()
);

