-- Migration: Workspace Roles and Invitations
-- This migration introduces the new three-tier role system (boss/manager/employee)
-- and adds workspace invitation functionality

-- Create new workspace role enum
CREATE TYPE workspace_role AS ENUM ('boss', 'manager', 'employee');

-- Create invitation status enum
CREATE TYPE invitation_status AS ENUM ('pending', 'accepted', 'declined', 'expired');

-- Create workspace_invitations table
CREATE TABLE IF NOT EXISTS workspace_invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  inviter_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invitee_email TEXT NOT NULL,
  role workspace_role NOT NULL DEFAULT 'employee',
  status invitation_status NOT NULL DEFAULT 'pending',
  token TEXT NOT NULL,
  expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  responded_at TIMESTAMP WITH TIME ZONE
);

-- Create indexes for workspace_invitations
CREATE INDEX IF NOT EXISTS workspace_invitations_workspace_idx ON workspace_invitations(workspace_id);
CREATE INDEX IF NOT EXISTS workspace_invitations_email_idx ON workspace_invitations(invitee_email);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_invitations_token_uq ON workspace_invitations(token);

-- Migrate existing workspace_members roles:
-- owner -> boss
-- admin -> manager
-- member -> employee
-- guest -> employee
UPDATE workspace_members SET role =
  CASE
    WHEN role = 'owner' THEN 'boss'
    WHEN role = 'admin' THEN 'manager'
    ELSE 'employee'
  END;

-- Alter workspace_members.role column to use the new enum type
-- First create a temporary column, then switch
ALTER TABLE workspace_members ADD COLUMN role_new workspace_role;

UPDATE workspace_members SET role_new = role::workspace_role;

ALTER TABLE workspace_members DROP COLUMN role;
ALTER TABLE workspace_members RENAME COLUMN role_new TO role;
ALTER TABLE workspace_members ALTER COLUMN role SET NOT NULL;
ALTER TABLE workspace_members ALTER COLUMN role SET DEFAULT 'employee';

-- Update approval_settings approver_roles to use new role names
-- Note: This is stored as JSON array, so we need to update the values
UPDATE workspace_approval_settings
SET approver_roles = (
  SELECT jsonb_agg(
    CASE elem::text
      WHEN '"owner"' THEN '"boss"'
      WHEN '"admin"' THEN '"manager"'
      WHEN '"member"' THEN '"employee"'
      ELSE elem
    END
  )
  FROM jsonb_array_elements(approver_roles::jsonb) elem
)
WHERE approver_roles IS NOT NULL;
