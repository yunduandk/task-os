ALTER TABLE "tasks"
  ADD COLUMN IF NOT EXISTS "created_by" uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'tasks_created_by_users_id_fk'
  ) THEN
    ALTER TABLE "tasks"
      ADD CONSTRAINT "tasks_created_by_users_id_fk"
      FOREIGN KEY ("created_by")
      REFERENCES "public"."users"("id")
      ON DELETE SET NULL
      ON UPDATE NO ACTION;
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS "tasks_creator_idx" ON "tasks" ("workspace_id", "created_by");
