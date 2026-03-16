CREATE TABLE "task_instance_overrides" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"occurrence_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'todo' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "rrule" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "rrule_tzid" text;--> statement-breakpoint
ALTER TABLE "task_instance_overrides" ADD CONSTRAINT "task_instance_overrides_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_instance_overrides" ADD CONSTRAINT "task_instance_overrides_workspace_task_fk" FOREIGN KEY ("workspace_id","task_id") REFERENCES "public"."tasks"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_instance_overrides_workspace_idx" ON "task_instance_overrides" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "task_instance_overrides_task_idx" ON "task_instance_overrides" USING btree ("workspace_id","task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_instance_overrides_uq" ON "task_instance_overrides" USING btree ("workspace_id","task_id","occurrence_at");