ALTER TABLE users
  ADD COLUMN IF NOT EXISTS feishu_open_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS users_feishu_open_id_uq
  ON users(feishu_open_id);

ALTER TABLE workspace_invitations
  ADD COLUMN IF NOT EXISTS invitee_feishu_open_id TEXT;
