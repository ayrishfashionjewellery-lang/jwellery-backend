# AYRA admin backend overnight handover

Review branch `feat/ayra-admin-backend-prep` in the attached backend worktree. It starts from the deployed Firebase Phase 24 backend. The administrator/frontend checkout and production data stayed outside this implementation.

- ADM-01 adds one protected dashboard summary with exact catalogue totals, scoped sandbox order counts, distinct zero and unavailable states, and bounded attention and recent-order lists.
- ADM-02 adds `saleEnabled` and `variantStatus` to inventory list and detail responses. The stock adjustment, replay and catalogue lifecycle paths retain their existing behavior.
- The authenticated live legacy dashboard showed 24 active products, four root categories and four collections. We verified error-prone frontend fallbacks but could not establish what triggered the historical zero-count report.

For Antigravity, the exact next action is to start the local backend from this branch and point the admin frontend’s existing local proxy at it. Replace the current dashboard fan-out with `GET /api/v1/admin/dashboard/summary`. Bind dashboard cards to `data.summary` and handle loading, error and unavailable states explicitly. Update inventory list/detail mapping to read the new fields and refresh inventory after adjustments. Keep admin authentication and storefront files outside that integration.

- [Dashboard contract](./ADM01_DASHBOARD_API_CONTRACT.md)
- [Dashboard accuracy and request comparison](./ADM01_DASHBOARD_ACCURACY_REPORT.md)
- [Catalogue and inventory contract](./ADM02_CATALOGUE_API_CONTRACT.md)

Verification used disposable loopback MongoDB 8.2.6 databases. All 201 backend unit tests passed. The first full live run passed 99 of 100 tests; the remaining test compared the entire inventory response with a pre-extension fixture. The legacy fields still compare exactly after excluding the two intentional additions. The corrected catalogue equivalence suite passed all seven tests, and the final dashboard suite passed all five, including missing required storage. Lint and formatting passed with two existing lint warnings in the product media script.

Production release of the admin revamp and ADM-03 are outside this checkpoint. Firebase Phase 24 is already deployed and awaits the separate owner Google sign-in test.
