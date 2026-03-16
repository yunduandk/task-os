# Error Model

API errors are returned as JSON:

```json
{
  "error": {
    "code": "CONFLICT",
    "message": "Version conflict",
    "details": { "expected": 2, "actual": 3 },
    "request_id": "..."
  }
}
```

## Codes (M0)

- `UNAUTHORIZED` (401): missing/invalid token
- `FORBIDDEN` (403): missing scope / actor not allowed
- `NOT_FOUND` (404): resource missing
- `VALIDATION_ERROR` (400): request shape invalid
- `CONFLICT` (409): optimistic concurrency / invalid state
- `POLICY_DENIED` (403): policy decision is `DENY`
- `REQUIRES_APPROVAL` (409): policy decision is `REQUIRE_APPROVAL` and approval not granted
- `INTERNAL` (500): unexpected server error

## Client Handling Rules

- Retryable:
  - `INTERNAL` (consider backoff)
  - network errors
- Not retryable without change:
  - `VALIDATION_ERROR`, `FORBIDDEN`, `POLICY_DENIED`
- Requires user action:
  - `REQUIRES_APPROVAL` (route to Approvals UI)
- Concurrency:
  - `CONFLICT` with `{ expected, actual }` should trigger refetch + repropose.

