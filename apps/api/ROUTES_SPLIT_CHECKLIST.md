# Routes Split Checklist

## Step 1 - Baseline and guardrails
- [x] Confirm giant file and baseline compile (`src/http/routes.ts`)
- [x] Freeze behavior-first rule (no endpoint contract changes during split)
- [x] Run baseline build

## Step 2 - Extract shared helpers/schemas
- [x] Move reusable route-local helpers to `src/http/routes/shared/*`
- [x] Keep `registerRoutes` behavior unchanged via imports
- [x] Run build after extraction

## Step 3 - Extract operation/notification utilities
- [x] Move non-route utility functions from `routes.ts` into shared modules
- [x] Keep function signatures stable for low-risk adoption
- [x] Run build after extraction

## Step 4 - Wire modular route registration entry
- [x] Introduce/extend modular router entry in `src/http/routes/index.ts`
- [x] Move first safe route group registration to module form
- [x] Run build and close with updated checklist status
