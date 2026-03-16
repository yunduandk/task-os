-- Migration: Add is_personal flag to workspaces
-- This allows hiding personal workspaces from the space list

ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS is_personal BOOLEAN NOT NULL DEFAULT FALSE;

-- Mark existing personal workspaces (named like "User's Workspace")
UPDATE workspaces SET is_personal = TRUE WHERE name LIKE '%''s Workspace';
