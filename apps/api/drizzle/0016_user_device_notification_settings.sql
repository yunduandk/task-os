-- User-level notification preferences (overrides workspace defaults)
CREATE TABLE IF NOT EXISTS user_notification_settings (
  user_id UUID PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  default_reminder_offset_minutes INT,
  email_enabled BOOLEAN NOT NULL DEFAULT true,
  push_enabled BOOLEAN NOT NULL DEFAULT true,
  dnd_enabled BOOLEAN NOT NULL DEFAULT false,
  dnd_start_min INT,
  dnd_end_min INT,
  tzid TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS user_notification_settings_user_idx ON user_notification_settings(user_id);

-- Device-level notification overrides
CREATE TABLE IF NOT EXISTS device_notification_settings (
  device_id UUID PRIMARY KEY NOT NULL REFERENCES push_devices(id) ON DELETE CASCADE,
  push_enabled BOOLEAN NOT NULL DEFAULT true,
  dnd_override BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS device_notification_settings_device_idx ON device_notification_settings(device_id);
