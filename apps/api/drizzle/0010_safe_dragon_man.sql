CREATE TABLE IF NOT EXISTS "task_attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"task_id" uuid NOT NULL REFERENCES "tasks"("id") ON DELETE CASCADE,
	"url" text NOT NULL,
	"title" text,
	"content_type" text,
	"bytes" integer,
	"created_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "task_attachments_workspace_task_idx" ON "task_attachments" ("workspace_id","task_id");
CREATE UNIQUE INDEX IF NOT EXISTS "task_attachments_workspace_task_url_uq" ON "task_attachments" ("workspace_id","task_id","url");

