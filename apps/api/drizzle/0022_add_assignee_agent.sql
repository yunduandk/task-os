-- Add assignee_agent_id to tasks table for AI agent assignment
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS assignee_agent_id UUID REFERENCES agents(id) ON DELETE SET NULL;

-- Add index for agent assignment queries
CREATE INDEX IF NOT EXISTS tasks_assignee_agent_idx ON tasks(workspace_id, assignee_agent_id);

COMMENT ON COLUMN tasks.assignee_agent_id IS 'AI Agent assigned to this task';
