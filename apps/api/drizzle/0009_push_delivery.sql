CREATE TABLE IF NOT EXISTS "push_devices" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "user_id" uuid REFERENCES "users"("id") ON DELETE set null,
  "provider" text NOT NULL DEFAULT 'dev',
  "platform" text NOT NULL DEFAULT 'unknown',
  "token" text NOT NULL,
  "label" text,
  "enabled" boolean NOT NULL DEFAULT true,
  "last_seen_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "push_devices_token_uq" ON "push_devices" ("workspace_id","provider","token");
CREATE INDEX IF NOT EXISTS "push_devices_workspace_idx" ON "push_devices" ("workspace_id","enabled","created_at");
CREATE INDEX IF NOT EXISTS "push_devices_user_idx" ON "push_devices" ("workspace_id","user_id","enabled");

CREATE TABLE IF NOT EXISTS "push_deliveries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "notification_id" uuid NOT NULL REFERENCES "notifications"("id") ON DELETE cascade,
  "device_id" uuid NOT NULL REFERENCES "push_devices"("id") ON DELETE cascade,
  "provider" text NOT NULL,
  "status" text NOT NULL DEFAULT 'pending',
  "attempts" integer NOT NULL DEFAULT 0,
  "last_error" text,
  "delivered_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "push_deliveries_uq" ON "push_deliveries" ("workspace_id","notification_id","device_id");
CREATE INDEX IF NOT EXISTS "push_deliveries_status_idx" ON "push_deliveries" ("workspace_id","status","created_at");

