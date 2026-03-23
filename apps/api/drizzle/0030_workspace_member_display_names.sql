ALTER TABLE "workspace_members"
ADD COLUMN "display_name" text;

UPDATE "workspace_members" AS wm
SET "display_name" = u."display_name"
FROM "users" AS u
WHERE u."id" = wm."user_id"
  AND wm."display_name" IS NULL;

ALTER TABLE "workspace_invitations"
ADD COLUMN "invitee_display_name" text;
