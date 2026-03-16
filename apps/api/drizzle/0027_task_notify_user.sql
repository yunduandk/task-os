ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS notify_user_id UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'tasks_notify_user_id_users_id_fk'
  ) THEN
    ALTER TABLE tasks
      ADD CONSTRAINT tasks_notify_user_id_users_id_fk
      FOREIGN KEY (notify_user_id)
      REFERENCES users(id)
      ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS tasks_notify_idx ON tasks (workspace_id, notify_user_id);
