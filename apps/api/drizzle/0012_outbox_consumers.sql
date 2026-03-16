CREATE TABLE IF NOT EXISTS "outbox_consumers" (
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "consumer" text NOT NULL,
  "cursor" integer NOT NULL DEFAULT 0,
  "attempts" integer NOT NULL DEFAULT 0,
  "next_attempt_at" timestamp with time zone NOT NULL DEFAULT now(),
  "last_error" text,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY ("workspace_id","consumer")
);

CREATE INDEX IF NOT EXISTS "outbox_consumers_due_idx" ON "outbox_consumers" ("consumer","next_attempt_at");

