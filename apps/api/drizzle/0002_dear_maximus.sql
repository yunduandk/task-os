ALTER TABLE "tasks" ADD COLUMN "source_type" text DEFAULT 'human' NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "source_ref" text;