-- AI Agents Collaboration System
-- Migration: Add agents registry and human-AI task assignment tables

-- Agents table: AI identity management
CREATE TABLE IF NOT EXISTS agents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    capabilities JSONB NOT NULL DEFAULT '[]',
    config JSONB NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'active',
    created_by UUID REFERENCES users(id),
    archived_at TIMESTAMPTZ,
    version INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexes for agents
CREATE INDEX IF NOT EXISTS agents_workspace_idx ON agents(workspace_id, created_at);
CREATE INDEX IF NOT EXISTS agents_status_idx ON agents(workspace_id, status);

-- Agent Task Assignments: Human-AI collaboration tracking
CREATE TABLE IF NOT EXISTS agent_task_assignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    assignment_type TEXT NOT NULL DEFAULT 'solo',
    state TEXT NOT NULL DEFAULT 'pending',
    human_user_id UUID REFERENCES users(id),
    agent_notes TEXT NOT NULL DEFAULT '',
    human_feedback TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexes for agent task assignments
CREATE INDEX IF NOT EXISTS agent_task_agent_idx ON agent_task_assignments(workspace_id, agent_id, state);
CREATE INDEX IF NOT EXISTS agent_task_task_idx ON agent_task_assignments(workspace_id, task_id);
CREATE INDEX IF NOT EXISTS agent_task_human_idx ON agent_task_assignments(workspace_id, human_user_id, state);
CREATE UNIQUE INDEX IF NOT EXISTS agent_task_uq ON agent_task_assignments(workspace_id, agent_id, task_id);

-- Comments for documentation
COMMENT ON TABLE agents IS 'AI Agent registry for workspace-specific AI identities';
COMMENT ON TABLE agent_task_assignments IS 'Tracks AI-human task collaboration state';
COMMENT ON COLUMN agent_task_assignments.assignment_type IS 'solo: AI only, collaborative: AI+human, review: AI done needs human review';
COMMENT ON COLUMN agent_task_assignments.state IS 'pending|in_progress|waiting_human|completed|failed';
