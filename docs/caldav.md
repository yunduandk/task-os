# CalDAV Gateway (MVP)

This repo includes a minimal CalDAV-compatible **VTODO** gateway so third-party clients can read/write tasks.

## Auth

Two options are supported:

- `Authorization: Bearer <token>`
- `Authorization: Basic <base64(user:token)>` (CalDAV clients commonly use Basic; the password is treated as the token)

To mint an app-specific CalDAV token:

- `POST /me/caldav-tokens` (requires a human token with `write`)

## Endpoints (MVP)

- Discovery:
  - `GET /.well-known/caldav` -> redirects to `/caldav/`
  - `PROPFIND /caldav/` (Depth: 0/1)
  - `PROPFIND /caldav/principal/` (Depth: 0/1)
- Collection:
  - `PROPFIND /caldav/tasks/` (Depth: 0/1)
  - `REPORT /caldav/tasks/` (MVP: supports `calendar-multiget` / `calendar-query` best-effort)
- Resource:
  - `GET /caldav/tasks/:uid.ics` -> `text/calendar` (VTODO) with `ETag`
  - `PROPFIND /caldav/tasks/:uid.ics` -> returns `getetag` + `getcontenttype`
  - `PUT /caldav/tasks/:uid.ics` -> creates/updates via ChangeSet pipeline
  - `DELETE /caldav/tasks/:uid.ics` -> proposes delete via ChangeSet pipeline (may require approval)

## Concurrency (ETag / If-Match)

- `GET` returns `ETag`.
- Updates and deletes require `If-Match` (otherwise `428 PRECONDITION_REQUIRED`).
- If `If-Match` does not match the current `ETag`, the server returns `412 PRECONDITION_FAILED`.

## ChangeSet / Approval

All CalDAV writes go through the ChangeSet pipeline.

If a write requires approval, the gateway returns `409 REQUIRES_APPROVAL` with `changeset_id` and `approval_id` in the JSON error details.

## Downgrade / Non-goals (MVP)

- TimeBlocks (timeboxing) are not exposed via CalDAV (VTODO has no native timeboxing semantics).
- Complex dependencies, attachments, advanced approval metadata are not represented in the VTODO surface.
- Custom `X-*` properties from clients are not preserved (may be dropped on update).
