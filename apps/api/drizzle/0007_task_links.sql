CREATE TABLE IF NOT EXISTS "task_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"task_id" uuid NOT NULL REFERENCES "tasks"("id") ON DELETE CASCADE,
	"url" text NOT NULL,
	"title" text,
	"created_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "task_links_workspace_task_idx" ON "task_links" ("workspace_id","task_id");
CREATE UNIQUE INDEX IF NOT EXISTS "task_links_workspace_task_url_uq" ON "task_links" ("workspace_id","task_id","url");

