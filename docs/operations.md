# Semantic Operations (ChangeSet)

All writes flow through `ChangeSet -> Policy -> (Approval) -> Apply`.

## Common Fields

- `idempotency_key` (required): client-generated string; must be stable across retries.
- `operations[]` (required): list of semantic operations.
- `expectedVersion` (optional): optimistic concurrency for task updates/deletes.

## Operation Types (M0)

### Lists

- `list.create`
  - `list.id?` (uuid; optional client-provided id, otherwise server generates)
  - `list.name` (string)
  - `list.sortOrder?` (int)
- `list.reorder`
  - `listId` (uuid)
  - `sortOrder` (int)

### List Sharing (P3 MVP)

- `list.access.set`
  - `listId` (uuid)
  - `access` (`workspace|restricted`)
- `list.member.add`
  - `listId` (uuid; must be `restricted`)
  - `userId` (uuid; must be a workspace member)
  - `role` (`viewer|editor`)
- `list.member.update_role`
  - `listId` (uuid; must be `restricted`)
  - `userId` (uuid; must be a workspace member)
  - `role` (`viewer|editor`)
- `list.member.remove`
  - `listId` (uuid; must be `restricted`)
  - `userId` (uuid)

### Workspace Members (P3 MVP)

- `workspace.member.add`
  - `member.email` (string; email)
  - `member.displayName?` (string)
  - `member.role` (`owner|admin|member|guest`)
- `workspace.member.update_role`
  - `userId` (uuid)
  - `role` (`owner|admin|member|guest`)
- `workspace.member.remove`
  - `userId` (uuid)

### Tasks

- `task.create`
  - `task.id?` (uuid; optional client-provided id, otherwise server generates)
  - `task.listId?` (uuid|null)
  - `task.title` (string)
  - `task.description?` (string)
  - `task.status?` (`todo|doing|done|canceled|draft`)
  - `task.priority?` (int)
  - `task.tags?` (string[])
  - `task.sourceType?` (`human|agent|integration|system`)
  - `task.sourceRef?` (string; optional origin hint like `ui.inbox_capture`)
  - `task.rrule?` (string|null; RFC5545 subset, e.g. `FREQ=DAILY;INTERVAL=1`)
  - `task.rruleTzid?` (string|null; IANA tzid like `America/Los_Angeles`)
  - `task.startAt?` (RFC3339 string|null)
  - `task.dueAt?` (RFC3339 string|null)
  - `task.estimatedMinutes?` (int|null)
  - `task.parentTaskId?` (uuid|null)
- `task.update`
  - `taskId` (uuid)
  - `patch` (object; must be non-empty)
  - `expectedVersion?` (int)
- `task.assign` (P3 MVP)
  - `taskId` (uuid)
  - `userId` (uuid|null; assign or unassign)
  - `expectedVersion?` (int)
- `task.watcher.add` (P3 MVP)
  - `taskId` (uuid)
  - `userId` (uuid)
- `task.watcher.remove` (P3 MVP)
  - `taskId` (uuid)
  - `userId` (uuid)
- `task.comment.add` (P3 MVP)
  - `taskId` (uuid)
  - `body` (string)
- `task.comment.remove` (P3 MVP)
  - `commentId` (uuid)
- `task.dependency.add` (P3 MVP)
  - `blockerTaskId` (uuid)
  - `blockedTaskId` (uuid)
- `task.dependency.remove` (P3 MVP)
  - `blockerTaskId` (uuid)
  - `blockedTaskId` (uuid)
- `task.soft_delete`
  - `taskId` (uuid)
  - `expectedVersion?` (int)
- `task.restore`
  - `taskId` (uuid)
  - `expectedVersion?` (int)
- `task.hard_delete`
  - `taskId` (uuid)
  - `expectedVersion?` (int)
  - Notes:
    - Irreversible.
    - Always requires approval.
    - Admin/owner only (MVP).
- `task.link.add`
  - `taskId` (uuid)
  - `link.url` (string)
  - `link.title?` (string)
- `task.link.remove`
  - `linkId` (uuid)
- `task.attachment.add`
  - `taskId` (uuid)
  - `attachment.url` (string)
  - `attachment.title?` (string)
  - `attachment.contentType?` (string; e.g. `application/pdf`)
  - `attachment.bytes?` (int; size hint)
- `task.attachment.remove`
  - `attachmentId` (uuid)
- `task.instance.set_status`
  - `taskId` (uuid)
  - `occurrenceAt` (RFC3339 string; the instance due timestamp)
  - `status` (`todo|done|skipped`)
- `task.instance.override`
  - `taskId` (uuid)
  - `occurrenceAt` (RFC3339 string; the instance due timestamp)
  - `patch.title?` (string)
  - `patch.description?` (string)
- `task.recurrence.modify_future`
  - `taskId` (uuid; the base recurring task)
  - `fromOccurrenceAt` (RFC3339 string; split point, inclusive for the new future task)
  - `patch` (object; must be non-empty; applies to the new future task)
  - Behavior: server sets `UNTIL=<fromOccurrenceAt-1ms>` on the old task RRULE and creates a new task anchored at `fromOccurrenceAt`.
  - Notes: existing per-occurrence overrides are not migrated to the new task (MVP).

### Reminders / Notifications (P1 MVP)

- `reminder.create`
  - `taskId` (uuid)
  - `kind` (`absolute|relative_due`)
  - `remindAt?` (RFC3339 string; required for `absolute`)
  - `offsetMinutes?` (int; used for `relative_due`, e.g. 30 for "30m before due")
  - `tzid?` (IANA tzid; used for `relative_due` semantics)
- `reminder.cancel`
  - `reminderId` (uuid)
- `reminder.retry`
  - `reminderId` (uuid; only `dead` reminders can be retried in MVP)
- `notification.ack`
  - `notificationId` (uuid)

### TimeBlocks (P1 MVP)

- `timeblock.create`
  - `timeblock.id?` (uuid; optional client-provided id, otherwise server generates)
  - `timeblock.taskId?` (uuid|null)
  - `timeblock.title?` (string)
  - `timeblock.startAt` (RFC3339 string)
  - `timeblock.endAt` (RFC3339 string; must be after startAt)
- `timeblock.update`
  - `timeblockId` (uuid)
  - `patch` (object; must be non-empty)
  - `expectedVersion?` (int)
- `timeblock.move`
  - `timeblockId` (uuid)
  - `startAt` (RFC3339 string)
  - `endAt` (RFC3339 string)
  - `expectedVersion?` (int)
- `timeblock.delete`
  - `timeblockId` (uuid)
  - `expectedVersion?` (int)

### Notification Settings (P1 MVP)

- `notification_settings.update`
  - `patch` (object; must be non-empty)
  - `patch.remindersEnabled?` (boolean)
  - `patch.approvalsEnabled?` (boolean)
  - `patch.agentFailuresEnabled?` (boolean)
  - `patch.syncFailuresEnabled?` (boolean)
  - `patch.dndEnabled?` (boolean)
  - `patch.dndStartMin?` (int|null; minutes since midnight in `tzid`)
  - `patch.dndEndMin?` (int|null; minutes since midnight in `tzid`)
  - `patch.tzid?` (string|null; IANA tzid like `Asia/Shanghai`)

## Policy (M0)

The server computes `policyDecision` and `riskScore`.

- Low-risk: create/update basic fields -> `ALLOW`
- High-risk: delete/restore, move list, change due/start -> `REQUIRE_APPROVAL`
- Missing scope `write` -> `DENY`

## Planning Helpers (P1 MVP)

These endpoints generate ChangeSets (and may create an AgentRun) but do not introduce new operation types.

- `POST /planning/today:propose`
  - Generates a batch of `timeblock.create` operations for "due today + overdue" tasks within a work window.
  - Supports `dry_run=true` to preview the computed diff without persisting.

## Attachment Uploads (S3, P3 MVP)

Attachments are still stored as `task.attachment.add` metadata rows. For object storage uploads:

- `POST /attachments:s3-presign`
  - Requires `write` scope.
  - Returns a pre-signed `put_url` and an `attachment_url` in the form `s3://bucket/key`.
  - The client should upload the bytes to `put_url`, then store `attachment_url` via `task.attachment.add`.
- `GET /task-attachments/:id/download-url`
  - Requires `read` scope and task access.
  - Returns a short-lived signed URL if the attachment is stored as `s3://...`, otherwise returns the original URL.
