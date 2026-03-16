ALTER TABLE "push_deliveries"
  ADD COLUMN IF NOT EXISTS "next_attempt_at" timestamp with time zone NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS "push_deliveries_retry_idx" ON "push_deliveries" ("workspace_id","status","next_attempt_at");

