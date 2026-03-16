-- Planning preferences for agent scheduling
CREATE TABLE IF NOT EXISTS planning_preferences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL, -- NULL = workspace default
  name TEXT NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT false,
  work_start TEXT NOT NULL DEFAULT '09:00', -- HH:MM
  work_end TEXT NOT NULL DEFAULT '17:00', -- HH:MM
  work_days JSONB NOT NULL DEFAULT '["MO","TU","WE","TH","FR"]',
  default_task_minutes INT NOT NULL DEFAULT 30,
  max_tasks_per_day INT NOT NULL DEFAULT 20,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS planning_preferences_workspace_idx ON planning_preferences(workspace_id);
CREATE INDEX IF NOT EXISTS planning_preferences_user_idx ON planning_preferences(workspace_id, user_id);
CREATE INDEX IF NOT EXISTS planning_preferences_default_idx ON planning_preferences(workspace_id, is_default);

-- Recurring unavailable times for agent scheduling
CREATE TABLE IF NOT EXISTS unavailable_times (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  rrule TEXT, -- e.g., FREQ=WEEKLY;BYDAY=MO,WE
  rrule_tzid TEXT,
  start_time TEXT NOT NULL, -- HH:MM
  end_time TEXT NOT NULL, -- HH:MM
  valid_from DATE, -- YYYY-MM-DD
  valid_until DATE, -- YYYY-MM-DD
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS unavailable_times_workspace_idx ON unavailable_times(workspace_id);
