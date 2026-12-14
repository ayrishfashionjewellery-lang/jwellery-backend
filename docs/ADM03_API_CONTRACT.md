# ADM-03 business management API

Contract version 1, branch `feat/ayra-adm03-backend`, based on `931b49f`. All paths below begin with `/api/v1/admin`. The endpoints are implemented on the backend branch and require the local or isolated integration environment until a separate production release is approved.

## Authentication and responses

Use the existing same-origin admin client, with credentials included and the existing `X-Ayra-Session: admin` convention. The server resolves the dedicated administrator cookie and checks the persisted admin role. It rejects customer sessions even when supplied in the admin cookie slot. A write or preview requires the configured admin `Origin`. A read may omit the header, and the server rejects a different supplied origin. Responses use `Cache-Control: no-store` and the existing API rate limiter.

The success envelope is `{ success: true, data, meta?, requestId }`. List metadata has `page`, `pageSize`, `totalItems`, `total` (same value), `totalPages`, and `hasNextPage`. Pages are 1–50, page sizes 1–100 with a default of 20. Stable sorting appends the public ID in the same sort direction. Response examples use synthetic data. The server never returns database object IDs, password hashes, Firebase IDs, session tokens, or recovery secrets on these routes.

Errors use `{ success: false, error: { code, message, details }, requestId }`. Invalid shape, unexpected fields, invalid filters and bounds return `400 VALIDATION_ERROR`. Missing admin sessions return `401 UNAUTHENTICATED`. Foreign origins or unauthorized capabilities return `403 FORBIDDEN`. Unknown resource IDs return `404 NOT_FOUND`. Invalid selected references return `422 VALIDATION_ERROR`. Rate limiting returns `429 RATE_LIMITED`. An unprepared database or gated staff operation returns `503 SERVICE_UNAVAILABLE`.

## Customer management

| Method and path               | Request                               | Success data                                                 |
| ----------------------------- | ------------------------------------- | ------------------------------------------------------------ |
| GET `/customers`              | List query below                      | `{ items, summary, capabilities }`                           |
| GET `/customers/:id`          | Customer public ID                    | `{ customer }`, including `orders`, `notes`, and `addresses` |
| PATCH `/customers/:id/status` | `{ status, reason, expectedStatus? }` | `{ customer }`                                               |
| POST `/customers/:id/notes`   | `{ body }`                            | 201 `{ note }`                                               |

List query supports `q` up to 80 characters, `status=all|active|disabled|suspended`, `registeredWindow=all|7d|30d|90d`, and `registeredFrom` or `registeredTo` ISO 8601 timestamps with explicit offset. Date bounds are inclusive at the start and exclusive at the end. Use a relative window or explicit bounds. Search matches a case-insensitive literal prefix on full name, email or normalized Indian mobile number. `sortBy=registeredAt|fullName`, `sortDir=asc|desc`, and paging are supported. Registration date descending is the default. The directory excludes admin accounts and uses explicit projections. Email verification is authoritative. Phone verification is unavailable and returned as null.

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "id": "cust_fixture",
        "fullName": "Radha Synthetic",
        "email": "radha@example.test",
        "emailVerified": true,
        "emailVerifiedAt": "2026-10-01T08:00:00.000Z",
        "phone": "+919123456789",
        "phoneVerified": null,
        "status": "active",
        "registeredAt": "2026-10-01T08:00:00.000Z",
        "ordersCount": null,
        "totalSpentPaise": null,
        "lastOrderAt": null
      }
    ],
    "summary": {
      "totalCustomers": 1,
      "newCustomers30d": 0,
      "activeCustomers": 1,
      "returningCustomers": null
    },
    "capabilities": {
      "lifecycleSupported": true,
      "notesSupported": true,
      "addressesSupported": false,
      "liveCommerceMetrics": false
    }
  },
  "meta": {
    "page": 1,
    "pageSize": 20,
    "total": 1,
    "totalItems": 1,
    "totalPages": 1,
    "hasNextPage": false
  },
  "requestId": "fixture"
}
```

Summary totals are global across customer accounts. New means registered in the last rolling 30 days, active means account status `active`, and total includes disabled and suspended accounts. Neither sandbox activity nor missing live metrics counts as zero orders, spending or returning customers. Live order totals, returning counts, last-order dates and commerce-based sorting are unavailable. Detail lists up to 20 most recent owned orders with `publicId`, `orderNumber` (currently null), `placedAt`, `orderState`, `fulfilmentState`, `paymentState`, `totalPaise` and `sandbox`. Label sandbox records explicitly. Address details are unavailable and `addresses` is null. Do not replace unavailable fields with an empty list or zero.

Status updates support `active ↔ disabled`. Suspension changes require separate review. `expectedStatus` is optional and recommended for stale form detection. A mismatch returns `409 CUSTOMER_STATUS_CONFLICT`. The trimmed reason is 5–240 characters and is required to confirm operator intent. It is not persisted as free-form audit metadata. A status transition increments the account authentication version, removes customer sessions and writes an audit event in the same transaction. Historical orders are preserved. Repeating the current status with a matching precondition returns the current record without another audit event. Reactivation requires a new login.

Notes are append-only (1–1,000 trimmed characters). A note returns `{ id, body, authorId, authorName, createdAt }`. Detail returns the latest 20 in reverse chronological order and resolves author names in one batch. Notes are private to this workspace. Audit responses omit note text. No notes edit or deletion endpoint is exposed.

## Promotions and coupons

| Method and path               | Request                                                  | Success data                           |
| ----------------------------- | -------------------------------------------------------- | -------------------------------------- |
| GET `/discounts`              | Paging, `q`, `status`, `type`, `sortBy`, `sortDir`       | `{ items, summary, capabilities }`     |
| GET `/discounts/:id`          | Promotion public ID                                      | `{ discount }`                         |
| POST `/discounts`             | Complete creation schema                                 | 201 `{ discount }`, initially disabled |
| PATCH `/discounts/:id`        | Partial creation fields plus current `revision`          | `{ discount }`                         |
| PATCH `/discounts/:id/status` | `{ revision, isActive }`                                 | `{ discount }`                         |
| DELETE `/discounts/:id`       | JSON body `{ revision }`                                 | `{ discount }`, archived               |
| POST `/discounts/:id/preview` | `{ customerId?, items: [{ productId, subtotalPaise }] }` | `{ preview }` without side effects     |

List status values are `all|archived|expired|disabled|scheduled|active`. Type is `all|fixed|percentage`. Sort by `createdAt|startsAt|code`, default `createdAt` descending. Search is a literal prefix on name or code. Global summary returns `totalPromotions`, `activePromotions`, `scheduledPromotions`, `expiredPromotions`. Each promotion returns the creation fields plus `id`, `revision`, `isActive`, `status`, `archivedAt`, `createdAt`, `updatedAt`, `redemptionCount`, `checkoutApplied: false`, and `redemptionTelemetryAvailable: false`.

```json
{
  "name": "Synthetic winter edit",
  "code": "FIXTURE-10",
  "description": "Example configuration",
  "discountType": "percentage",
  "discountValue": 10.25,
  "maxDiscountPaise": 3000,
  "minPurchasePaise": 25000,
  "applicability": { "scope": "categories", "targetIds": ["fixture-rings"] },
  "eligibility": { "mode": "all", "customerIds": [] },
  "usageLimits": { "totalLimit": 50, "perCustomerLimit": 1 },
  "startsAt": "2027-01-01T09:00:00+05:30",
  "endsAt": "2027-02-01T09:00:00+05:30"
}
```

Names take 2–120 characters and descriptions at most 500. Codes are trimmed, uppercased and globally unique, including archived codes. Allowed codes are 3–40 ASCII letters, digits or hyphens with an alphanumeric first character. Percentage values take 1–100 with up to two decimal places. Fixed values take integer INR paise, at least 100. Caps apply to percentage promotions only. Minimum purchase defaults to zero. All monetary inputs are bounded at 1 trillion paise per field. Timestamps require an explicit offset and are stored and returned in UTC. Ends must follow starts. A null end means no scheduled expiration.

Scope is `all|products|categories|collections`. Restricted scopes require 1–100 distinct targets. Products use public IDs. Categories and collections use slugs, following the AYRA catalogue API. Customer eligibility is `all|selected_customers` and supports up to 200 distinct customer public IDs. Existing non-archived catalogue targets and customer roles are checked on create, edit and enable. The owner can configure total and per-customer limits from 1 through 1 billion or null. Per-customer cannot exceed the total. Usage counters, first-order eligibility and stacking have no checkout integration.

Lifecycle precedence is archived, expired, disabled, scheduled, active. An end instant is exclusive. Creates begin at revision 0, disabled. Management status is available for administrative previews. It does not activate checkout. Edit, status and archive use a transaction plus revision compare-and-set. A stale revision returns `409 REVISION_CONFLICT`, duplicate normalized code returns `409 COUPON_CODE_CONFLICT`, and an archived edit returns `409 PROMOTION_ARCHIVED`. Expired promotions cannot be enabled until their schedule is changed.

Preview accepts 1–50 synthetic line subtotals, integer INR paise. It verifies that products are active, resolves current taxonomy membership, and checks selected customer status. The minimum is evaluated on the full proposed subtotal. The estimated percentage is calculated on qualifying lines and rounded down to paise. Fixed amounts and percentage caps are limited to the eligible subtotal. Results are indicative, based on admin-supplied prices and pending owner approval for commercial pricing rules.

```json
{
  "success": true,
  "data": {
    "preview": {
      "eligible": true,
      "reason": null,
      "currency": "INR",
      "discountPaise": 3000,
      "eligibleSubtotalPaise": 35000,
      "previewOnly": true,
      "applied": false,
      "redemptionReserved": false,
      "pricingSource": "admin-supplied-test-subtotals"
    }
  },
  "requestId": "fixture"
}
```

Ineligible previews return HTTP 200 with `eligible: false`, zero discount, and a reason such as `archived`, `expired`, `disabled`, `scheduled`, `customer_ineligible`, `catalogue_item_unavailable`, `minimum_purchase_not_met`, `no_eligible_items` or `total_limit_reached`. Customer-specific redemption tracking remains unavailable. Preview performs no writes and reserves no redemption.

## Staff and audit

`GET /access` returns paginated legacy administrator identities with `id`, `fullName`, `username`, `status`, `createdAt` and `role: "legacy_admin"`. Data also contains `roles`, `roleMatrix`, `invitations: null` and capabilities. Only `staffDirectory` is true. `GET /access/audit` returns paginated `{ items }` across customer notes/status and promotion changes. Audit rows contain `id`, `actorId`, `action`, `domain`, `resourceId`, `createdAt`, `changedFields` and optional previous and next states. Audit rows never return note text, reasons, addresses, contact details or secrets.

| Proposed role     | Dashboard | Products, categories, collections, media | Inventory   | Orders      | Customers   | Discounts   | Settings    | Staff       |
| ----------------- | --------- | ---------------------------------------- | ----------- | ----------- | ----------- | ----------- | ----------- | ----------- |
| Store Owner       | Read      | Manage                                   | Manage      | Manage      | Manage      | Manage      | Manage      | Manage      |
| Store Manager     | Read      | Manage                                   | Manage      | Manage      | Manage      | Manage      | Read        | Unavailable |
| Catalogue Manager | Read      | Manage                                   | Manage      | Unavailable | Unavailable | Unavailable | Unavailable | Unavailable |
| Order Manager     | Read      | Unavailable                              | Read        | Manage      | Read        | Unavailable | Unavailable | Unavailable |
| Customer Support  | Read      | Unavailable                              | Unavailable | Read        | Read        | Unavailable | Unavailable | Unavailable |

Manage means read and write for the area. Current customer, discounts and access routes enforce the relevant server-side read/write permissions against the existing legacy admin session. The matrix is proposed metadata. Existing admin identity, authentication and authorization paths are preserved. No request may assign a proposed role to itself or anyone else. `POST /access/invitations`, `POST /access/invitations/:id/resend`, `DELETE /access/invitations/:id`, and `PATCH /access/staff/:id/role|status` return 503 to authenticated legacy admins and write nothing. There is no invitation acceptance endpoint or invitation delivery. Blocking all staff mutations protects the current owner from deactivation or demotion in this release.

Before activating scoped staff, approve the permission and PII policy and choose the identity, MFA, invite delivery and expiry rules. Extend enforcement to every existing admin resource and keep legacy identities intact. Store role assignment separately from credentials, reject unauthorized grants, and serialize owner-changing operations on a shared transaction guard. In the same transaction ensure at least one active owner remains, prevent self-lockout, increment affected auth versions, revoke sessions, and append the audit event. These active staff workflows require owner approval and are unavailable in ADM-03.

## Antigravity integration

1. Use these endpoints through the production-compatible admin client in the disposable integration environment. Keep development fixtures explicitly selected and never silently use them after an API failure.
2. Gate lifecycle, notes, previews and staff buttons from response capabilities. Treat null metrics and addresses as unavailable. Display operator-safe server errors and refresh after a revision or status conflict.
3. Map category/collection targets to slugs and products/customers to API public IDs. Send the whole nested applicability, eligibility or limits object when changing it.
4. Keep commercial checkout, invitations and role assignment hidden or unavailable. Preview prices are administrator-supplied examples. Real redemption requires separately approved pricing and eligibility rules, immutable order snapshots, atomic conditional total and per-customer redemption counters, unique retry keys, and quote/order transaction integration in ADM-04.

## Storage preparation and rollback

The isolated setup command is `MONGODB_TEST_URI=mongodb://127.0.0.1:PORT/ayra_adm03_test node scripts/prepare-adm03-test-storage.mjs`. It refuses hosted connections and requires a writable replica-set primary. It creates indexes only. Production requires a separately approved read-only inventory and additive migration. No backfill or index replacement is required.

| Collection            | Additional index keys and options                                                                                                                                                                                                               |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`               | `{role:1,createdAt:-1,publicId:-1}` named `adm03_customer_registration`; `{role:1,status:1,createdAt:-1,publicId:-1}` named `adm03_customer_status_registration`; `{role:1,fullName:1,publicId:1}` named `adm03_customer_name`. All non-unique. |
| `promotions`          | `{publicId:1}` unique; `{code:1}` unique named `adm03_coupon_code`; `{createdAt:-1,publicId:-1}`; `{startsAt:1,publicId:1}`.                                                                                                                    |
| `adminbusinessevents` | `{publicId:1}` unique; `{domain:1,resourceId:1,action:1,createdAt:-1,publicId:-1}`; `{createdAt:-1,publicId:-1}`.                                                                                                                               |

Before any future migration, confirm namespace, compare exact names, ordered keys and options, and check duplicates for public IDs and canonical coupon codes if collections already exist. Stop on conflicts. Compare exact counts before and after and rerun the plan. Indexes are additive and existing auth readiness does not depend on the new models. Roll back the application first and retain the additive indexes, notes and audit records. A previous application version still respects a customer's disabled status and revoked sessions. Reinstatement is an explicit operator action.

## Verification and decisions

Reviewed Antigravity's `docs/ADM03_BACKEND_REQUIREMENTS.md` and its fail-closed live adapter. The adapter still requires wiring on the frontend branch. The local clone of SV Hub at `5690b67` provided functional examples for the customer directory, coupon controller and redemption service, staff invitations, roles, last-super-admin checks, and audit metadata. AYRA reuses its existing customer identity, opaque sessions, catalogue models and order indexes.

Verification on the isolated MongoDB 8.2.6 replica set passed 200 regression tests and 115 integration tests with zero automatic retries, including the existing ADM-01/02, administrator, customer and Firebase Google regressions. New tests cover namespace and role isolation, literal search, pagination, ownership, session revocation, promotion preview, duplicate codes, concurrent revisions, rate limiting, safe audit and blocked staff mutations. Applying the local index setup twice succeeded. In a 2,502-customer fixture, the indexed first page examined 20 keys and 20 documents for 20 results. The measured local HTTP request including totals took 3 ms. Search and count behavior will vary with dataset size and data distribution. ESLint had no errors and retained two existing warnings in the unrelated media maintenance script.

Pending owner decisions cover saved-address access, what qualifies as a live order or returning customer, how refunds affect spend, the staff permissions and identity policies above, audit and note retention, and commercial rules for minimums, caps, rounding, usage, stacking, refunds, first orders and checkout activation. These decisions do not block isolated integration of the implemented management routes.

### Authenticated preview compatibility

The integration preview exercises the normal database bootstrap, including strict query handling and Mongoose filter sanitization. ADM-03 constructs its bounded date, membership and lifecycle selectors on the server and marks those operator objects as trusted after request validation. Global sanitization and strict query handling remain enabled. The full suite passed again with the production-style bootstrap in the ADM-03 integration tests. The frontend fixture preview remains separate from the real API.
