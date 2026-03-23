BEGIN;

UPDATE workspace_invitations
SET role = 'employee'
WHERE role = 'manager';

ALTER TYPE workspace_role RENAME TO workspace_role_old;

CREATE TYPE workspace_role AS ENUM ('boss', 'employee');

ALTER TABLE workspace_members
  ALTER COLUMN role DROP DEFAULT,
  ALTER COLUMN role TYPE workspace_role
  USING role::text::workspace_role,
  ALTER COLUMN role SET DEFAULT 'employee';

ALTER TABLE workspace_invitations
  ALTER COLUMN role DROP DEFAULT,
  ALTER COLUMN role TYPE workspace_role
  USING role::text::workspace_role,
  ALTER COLUMN role SET DEFAULT 'employee';

DROP TYPE workspace_role_old;

COMMIT;
