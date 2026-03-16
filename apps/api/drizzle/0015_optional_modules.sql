-- Optional personal modules (TickTick-like): Pomodoro / Habits / Anniversaries.

CREATE TABLE IF NOT EXISTS "focus_sessions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "task_id" uuid REFERENCES "tasks"("id") ON DELETE SET NULL,
  "kind" text NOT NULL DEFAULT 'pomodoro',
  "title" text NOT NULL DEFAULT '',
  "planned_seconds" integer NOT NULL DEFAULT 1500,
  "started_at" timestamp with time zone NOT NULL,
  "ended_at" timestamp with time zone,
  "status" text NOT NULL DEFAULT 'running',
  "version" integer NOT NULL DEFAULT 0,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "focus_sessions_workspace_idx" ON "focus_sessions" ("workspace_id","created_at");
CREATE INDEX IF NOT EXISTS "focus_sessions_status_idx" ON "focus_sessions" ("workspace_id","status","created_at");
CREATE INDEX IF NOT EXISTS "focus_sessions_user_idx" ON "focus_sessions" ("workspace_id","user_id","created_at");

CREATE TABLE IF NOT EXISTS "habits" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "title" text NOT NULL,
  "notes" text NOT NULL DEFAULT '',
  "rrule" text,
  "rrule_tzid" text,
  "target_per_day" integer NOT NULL DEFAULT 1,
  "unit" text NOT NULL DEFAULT '次',
  "archived_at" timestamp with time zone,
  "version" integer NOT NULL DEFAULT 0,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "habits_workspace_idx" ON "habits" ("workspace_id","created_at");
CREATE INDEX IF NOT EXISTS "habits_archived_idx" ON "habits" ("workspace_id","archived_at");

CREATE TABLE IF NOT EXISTS "habit_entries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "habit_id" uuid NOT NULL REFERENCES "habits"("id") ON DELETE CASCADE,
  "day" text NOT NULL,
  "count" integer NOT NULL DEFAULT 0,
  "status" text NOT NULL DEFAULT 'active',
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "habit_entries_habit_idx" ON "habit_entries" ("workspace_id","habit_id","day");
CREATE UNIQUE INDEX IF NOT EXISTS "habit_entries_uq" ON "habit_entries" ("workspace_id","habit_id","day");

CREATE TABLE IF NOT EXISTS "anniversaries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "title" text NOT NULL,
  "date" text NOT NULL,
  "tzid" text,
  "is_yearly" boolean NOT NULL DEFAULT true,
  "notes" text NOT NULL DEFAULT '',
  "deleted_at" timestamp with time zone,
  "version" integer NOT NULL DEFAULT 0,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "anniversaries_workspace_idx" ON "anniversaries" ("workspace_id","created_at");
CREATE INDEX IF NOT EXISTS "anniversaries_date_idx" ON "anniversaries" ("workspace_id","date");
CREATE INDEX IF NOT EXISTS "anniversaries_deleted_idx" ON "anniversaries" ("workspace_id","deleted_at");

