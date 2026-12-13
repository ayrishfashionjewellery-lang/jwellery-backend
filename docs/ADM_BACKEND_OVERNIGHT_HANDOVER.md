# AYRA admin backend overnight handover

Review branch `feat/ayra-admin-backend-prep` in the attached backend worktree. It starts from the deployed Firebase Phase 24 backend. The administrator/frontend checkout and production data stayed outside this implementation.

- ADM-01 adds one protected dashboard summary with exact catalogue totals, scoped sandbox order counts, distinct zero and unavailable states, and bounded attention and recent-order lists.
- ADM-02 adds `saleEnabled` and `variantStatus` to inventory list and detail responses. The stock adjustment, replay and catalogue lifecycle paths retain their existing behavior.
- The authenticated live legacy dashboard showed 24 active products, four root categories and four collections. We verified error-prone frontend fallbacks but could not establish what triggered the historical zero-count report.

For Antigravity, the exact next action is to start the local backend from this branch and point the admin frontend’s existing local proxy at it. Replace the current dashboard fan-out with `GET /api/v1/admin/dashboard/summary`. Bind dashboard cards to `data.summary` and handle loading, error and unavailable states explicitly. Update inventory list/detail mapping to read the new fields and refresh inventory after adjustments. Keep admin authentication and storefront files outside that integration.

## ADM-01 integration notes for Antigravity

- Use the single response at `payload.data.summary` for counts, recent orders and refresh. The frontend worktree still called the legacy order adapter during the acceptance review.
- The legacy dashboard labeled test-ledger results “Total Orders” and “Pending Orders.” The summary's `orders.scope` is `sandbox` even in production mode. Keep commercial totals and recent business orders unavailable while `sales.available` is false. A separately labeled sandbox view may display the scoped order metrics. The sandbox `orders.pending` count means awaiting payment.
- Show a numeric zero only from an available metric. A missing order collection returns null order metrics with HTTP 200. A missing required catalogue or customer collection returns HTTP 503 and should retain the dashboard's retry action.
- Map `inventory.lowStockVariants`, `inventory.outOfStockVariants` and `inventory.uninitializedVariants` to their own labels. Keep inventory adjustment responses on their existing contract.

- [Dashboard contract](./ADM01_DASHBOARD_API_CONTRACT.md)
- [Dashboard accuracy and request comparison](./ADM01_DASHBOARD_ACCURACY_REPORT.md)
- [Catalogue and inventory contract](./ADM02_CATALOGUE_API_CONTRACT.md)

## Final backend acceptance

The branch contains the fetched backend `origin/main` at `c46fd92e085c3b47cb0c93a76834f0cc87c72898`. Firebase, middleware and authentication policies match that base. No reconciliation commit was needed.

- `npm test -- --retry 0` passed 201 of 201 tests in 15 files.
- `npm run test:db -- --retry 0` passed 102 of 102 tests in 11 files on a disposable loopback MongoDB 8.2.6 replica set.
- The dashboard fixtures covered empty initialized storage, unavailable required and optional storage, lifecycle totals, stock states, administrator access, customer rejection and bounded response lists. The production-configured fixture returned sandbox-scoped orders, excluded a non-sandbox sentinel and kept sales unavailable without monetary totals.
- Legacy inventory fields and pagination matched the reference contract. Stock underflow, overflow, reservation protection, concurrent adjustments and idempotent replay passed. Lint and formatting passed with two existing media-script lint warnings.

There are no backend merge blockers. Before frontend acceptance, Antigravity should verify the dashboard's commercial cards show unavailable data and any sandbox view labels its data as sandbox.

Production release of the admin revamp and ADM-03 are outside this checkpoint. Firebase Phase 24 is already deployed and awaits the separate owner Google sign-in test.
