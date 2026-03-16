CREATE TYPE "public"."list_status" AS ENUM('active', 'completed', 'archived', 'deferred', 'suspended');--> statement-breakpoint
ALTER TABLE "lists" ADD COLUMN "status" "list_status" DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "lists" ADD COLUMN "completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "lists" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "lists" ADD COLUMN "suspended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "lists" ADD COLUMN "deferred_until" timestamp with time zone;