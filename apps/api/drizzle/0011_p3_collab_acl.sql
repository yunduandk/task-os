ALTER TABLE "lists" ADD COLUMN IF NOT EXISTS "access" text NOT NULL DEFAULT 'workspace';

CREATE TABLE IF NOT EXISTS "list_members" (
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "list_id" uuid NOT NULL REFERENCES "lists"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "role" text NOT NULL DEFAULT 'viewer',
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "list_members_pk" PRIMARY KEY ("workspace_id","list_id","user_id")
);

CREATE INDEX IF NOT EXISTS "list_members_list_idx" ON "list_members" ("workspace_id","list_id");
CREATE INDEX IF NOT EXISTS "list_members_user_idx" ON "list_members" ("workspace_id","user_id");

ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "assignee_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS "tasks_assignee_idx" ON "tasks" ("workspace_id","assignee_user_id");

CREATE TABLE IF NOT EXISTS "task_watchers" (
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "task_id" uuid NOT NULL REFERENCES "tasks"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "task_watchers_pk" PRIMARY KEY ("workspace_id","task_id","user_id")
);

CREATE INDEX IF NOT EXISTS "task_watchers_task_idx" ON "task_watchers" ("workspace_id","task_id");
CREATE INDEX IF NOT EXISTS "task_watchers_user_idx" ON "task_watchers" ("workspace_id","user_id");

CREATE TABLE IF NOT EXISTS "task_comments" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "task_id" uuid NOT NULL REFERENCES "tasks"("id") ON DELETE CASCADE,
  "author_actor_type" actor_type NOT NULL,
  "author_actor_id" uuid NOT NULL,
  "body" text NOT NULL,
  "deleted_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "task_comments_task_idx" ON "task_comments" ("workspace_id","task_id","created_at");

CREATE TABLE IF NOT EXISTS "task_dependencies" (
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "blocker_task_id" uuid NOT NULL REFERENCES "tasks"("id") ON DELETE CASCADE,
  "blocked_task_id" uuid NOT NULL REFERENCES "tasks"("id") ON DELETE CASCADE,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "task_dependencies_pk" PRIMARY KEY ("workspace_id","blocker_task_id","blocked_task_id")
);

CREATE INDEX IF NOT EXISTS "task_dependencies_blocked_idx" ON "task_dependencies" ("workspace_id","blocked_task_id");
CREATE INDEX IF NOT EXISTS "task_dependencies_blocker_idx" ON "task_dependencies" ("workspace_id","blocker_task_id");

