# AYRA ADM-02 API handover for Antigravity

## Connection and response envelopes

Base path is `/api/v1/admin` throughout this handover. Use the existing same-origin admin adapter, with cookies and `X-Ayra-Session: admin` as used by the shared auth adapter. The admin cookie is `ayra_admin_session` locally and `__Host-ayra_admin_session` in production. A signed-in customer cannot use it as an admin credential. All writes require the exact `ADMIN_ORIGIN` in the Origin header. GETs may omit Origin or send the admin Origin. Admin responses are served with `Cache-Control: no-store`. Existing username, password, MFA, storefront sessions and Firebase Google sign-in use the [authentication contract](./AUTHENTICATION_API_CONTRACT.md).

All successful lists return `data.items` and top-level `meta` with `page`, `pageSize`, `totalItems`, `totalPages` and `hasNextPage`. Pagination defaults to page 1 and 12 rows, permits pages 1–50 and sizes 1–48, and rejects invalid values and unknown query fields. An empty page can have a positive total. Use `hasNextPage` to control navigation. Status filters accept `draft`, `active` and `archived`.

```json
{
  "success": true,
  "data": { "items": [] },
  "meta": { "page": 1, "pageSize": 12, "totalItems": 0, "totalPages": 0, "hasNextPage": false },
  "requestId": "example"
}
```

```json
{
  "success": false,
  "error": {
    "code": "CATALOGUE_CONFLICT",
    "message": "Archive or move dependent catalogue records first"
  },
  "requestId": "example"
}
```

Validation failures use HTTP 400 `VALIDATION_ERROR` with optional `error.details[]` containing `path` and `message`. Handle invalid or missing admin credentials (401), wrong origin or access (403), unknown resources (404), lifecycle or duplicate identity conflicts (409), request size (413), unsupported upload types (415), rate limits (429), provider failures (502) and unavailable storage or uploads (503). Display an explicit error for unavailable data. Treat numeric zero as an available count returned by the API.

## Products and variants

| Method and path                           | Success                                              | Input                                                                                        |
| ----------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| GET `/products`                           | 200 `items[]` product summaries ordered by public ID | Pagination and optional `status`                                                             |
| POST `/products`                          | 201 `product` detail                                 | Product create fields                                                                        |
| GET `/products/:id`                       | 200 `product` detail                                 | Public product ID                                                                            |
| PATCH `/products/:id`                     | 200 `product` detail                                 | Any editable create fields plus optional `status: "active" \| "archived"`                    |
| GET `/products/:id/variants`              | 200 `items[]` variant records ordered by public ID   | Pagination and optional `status`                                                             |
| POST `/products/:id/variants`             | 201 `variant`                                        | Variant create fields                                                                        |
| GET `/products/:id/variants/:variantId`   | 200 `variant`                                        | IDs of the parent and variant                                                                |
| PATCH `/products/:id/variants/:variantId` | 200 `variant`                                        | Editable create fields, optional `status: "active" \| "archived"` and `saleEnabled: boolean` |

Product create example

```json
{
  "id": "fixture-ring",
  "slug": "fixture-ring",
  "name": "Fixture Ring",
  "description": "Sample listing",
  "category": "rings",
  "subcategory": null,
  "collections": ["summer"],
  "images": [
    { "url": "https://media.example.test/ring.webp", "alt": "Front view", "role": "primary" }
  ]
}
```

- Required fields are `slug`, `name` (1–180 trimmed characters), `description` (1–8000) and the root `category` slug. Supply `subcategory` as a child slug or null to clear it. Supply `collections` as up to 24 distinct slugs, using an empty array to clear membership. Omitted PATCH fields retain their values. Moving to another category requires clearing or replacing an incompatible child in the same request.
- Optional fields include `id` (generated if omitted), `tags` (up to 40 nonempty strings of 80 characters), `occasions` and `gifting` (up to 16 distinct slugs each), and nullable `baseMaterial`, `finish` and `plating` (up to 120 characters). `decorativeStones` accepts at most 16 records with required `label` (up to 120) and optional `color`, `shape` and `setting` (up to 80 each). `featured`, `newArrival` and `specificationsVerified` are booleans. `bestsellerRank` is a positive integer or null. Verification requires a supplier specification field and resets when the material, plating or stones change unless supplied explicitly.
- Slugs have up to 160 characters and match `^[a-z0-9]+(?:-[a-z0-9]+)*$`. Public IDs have the same limit and permit consecutive internal hyphens. IDs are immutable. PATCH bodies must be nonempty. Archived products and variants are read-only and published product slugs are reserved.
- `images` is a full array replacement on product or variant PATCH. Supply up to 24 `{url,alt,role?}` objects. URLs are credential-free HTTPS on a configured media origin with no query or fragment, at most 2048 characters. Alt text is 1–250 trimmed characters. Roles are `primary`, `alternate`, `detail`, `scale` and `other` (default on read). A gallery can have one primary. Use the dedicated media routes for single-image edits.
- A draft becomes active only with active assigned taxonomy, an approved primary product image and an active priced variant. A published product must retain those dependencies. Archive via PATCH `{"status":"archived"}`. Archival does not erase historical references.

Product detail response example

```json
{
  "success": true,
  "data": {
    "product": {
      "id": "fixture-ring",
      "slug": "fixture-ring",
      "name": "Fixture Ring",
      "status": "draft",
      "featured": false,
      "demonstration": false,
      "images": [],
      "publishedAt": null,
      "updatedAt": "2026-12-13T12:00:00.000Z",
      "description": "Sample listing",
      "category": "rings",
      "subcategory": null,
      "collections": [],
      "tags": [],
      "occasions": [],
      "gifting": [],
      "finish": null,
      "baseMaterial": null,
      "plating": null,
      "decorativeStones": [],
      "specificationsVerified": false,
      "newArrival": false,
      "bestsellerRank": null
    }
  },
  "requestId": "example"
}
```

The list summary returns `id`, `slug`, `name`, `status`, `featured`, `demonstration`, `images`, `publishedAt` and `updatedAt`.

Variant create and successful write examples

```json
{
  "id": "fixture-ring-size-7",
  "sku": "ring-7",
  "pricePaise": 129900,
  "currency": "INR",
  "options": {
    "finish": "polished",
    "size": "7",
    "lengthMm": 18,
    "other": [{ "name": "stone-color", "value": "clear" }]
  }
}
```

```json
{
  "success": true,
  "data": {
    "variant": {
      "id": "fixture-ring-size-7",
      "productId": "fixture-ring",
      "sku": "RING-7",
      "options": {
        "finish": "polished",
        "size": "7",
        "lengthMm": 18,
        "other": [{ "name": "stone-color", "value": "clear" }]
      },
      "pricePaise": 129900,
      "currency": "INR",
      "saleEnabled": false,
      "status": "draft",
      "images": [],
      "updatedAt": "2026-12-13T12:00:00.000Z"
    }
  },
  "requestId": "example"
}
```

Each variant needs a non-negative safe integer `pricePaise`. Currency is `INR` and defaults to it if omitted. Optional SKU is null or 1–80 characters, trimmed, uppercased and globally unique. Options permit finish and size up to 100 characters, positive integer `lengthMm`, and up to eight distinct entries in `other` with lowercase key names and values up to 100 characters. Finish, size and length keys are reserved from `other`. The normalized option combination is unique per product. PATCH `options` replaces the object. A product supports at most 48 variants. New variants start as drafts with sale disabled. `saleEnabled` is the existing variant flag, independent of commercial checkout readiness.

## Categories, subcategories and collections

| Resource       | List and create                               | Read, edit or archive                                               |
| -------------- | --------------------------------------------- | ------------------------------------------------------------------- |
| Root category  | GET or POST `/categories`                     | GET, PATCH or DELETE `/categories/:slug`                            |
| Child category | GET or POST `/categories/:slug/subcategories` | GET, PATCH or DELETE `/categories/:slug/subcategories/:subcategory` |
| Collection     | GET or POST `/collections`                    | GET, PATCH or DELETE `/collections/:slug`                           |

List returns 200 and supports pagination and lifecycle filtering. Create returns 201 and starts a draft. Body example `{"slug":"summer","name":"Summer Edit","description":"Seasonal catalogue","sortOrder":10,"images":[]}`. Slug and name are required. Description is nullable and at most 2000 characters. Sort order is a non-negative safe integer, default 0. Apply the same image rules as for products. Lists sort by sort order, then slug. PATCH accepts any create field and `status: "active" | "archived"`. A successful GET, PATCH or DELETE returns 200 with `data.category`, `data.subcategory` or `data.collection`.

Category slugs are unique among siblings. Collection slugs are globally unique. Archived slugs stay reserved. An active child requires an active parent. A category with a draft or active child, or any taxonomy node with a draft or active product, cannot archive. DELETE is an archive operation, equivalent to PATCH with `{"status":"archived"}`. A second archive of an already archived record returns 409.

Collection responses add `linkedProductCount`, which counts distinct product documents in every lifecycle state. An archived product may still be linked historically. The count is 0 for a newly created collection.

```json
{
  "success": true,
  "data": {
    "collection": {
      "slug": "summer",
      "name": "Summer Edit",
      "description": "Seasonal catalogue",
      "images": [],
      "sortOrder": 10,
      "status": "active",
      "linkedProductCount": 0
    }
  },
  "requestId": "example"
}
```

| Method and path                     | Contract                                                                                                                          |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| GET `/collections/:slug/products`   | 200 product summary `items[]` in public-ID order, with pagination and optional `status`. `meta.totalItems` is the filtered count. |
| PATCH `/collections/:slug/products` | 200 `data.membership`. Atomic add and remove of 1–48 distinct public product IDs across both arrays. Omitted arrays are empty.    |

```json
{ "add": ["fixture-ring"], "remove": ["fixture-chain"] }
```

```json
{
  "success": true,
  "data": { "membership": { "slug": "summer", "linkedProductCount": 2, "modifiedProducts": 2 } },
  "requestId": "example"
}
```

Repeating an already applied membership batch returns `modifiedProducts: 0` when the target records are still editable. An unknown product rejects the batch with 404. Archived products and collections are read-only. Attaching a published product to a draft collection or exceeding 24 collections per product returns 409.

## Media

| Method and path                                               | Request and response                                                                                                                                                    |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET `/media`                                                  | 200 paginated product groups with approved gallery references. Optional `status`, `productId` and `role`. Role filter matches groups and filters their returned images. |
| GET `/media/products/:productId`                              | 200 `data.media` with one group. Existing product with no images returns an empty `images` array.                                                                       |
| POST `/media/products/:productId/images?alt=…&role=…`         | 201 `data.media`. Raw image request body. Omitted role displays as `other`.                                                                                             |
| PUT `/media/products/:productId/images/:imageId?alt=…&role=…` | 200 `data.media`. Raw image body for replacement. Omitted role retains the replaced image's role. The response carries a new image ID.                                  |
| PATCH `/media/products/:productId/images/:imageId`            | 200 `data.media`. JSON with `alt`, `role` or both. Promote with `{"role":"primary"}`. The previous primary becomes `alternate`.                                         |
| DELETE `/media/products/:productId/images/:imageId`           | 200 `data.media`. Unlinks the specified image.                                                                                                                          |

Upload example

```http
POST /api/v1/admin/media/products/fixture-ring/images?alt=Ring%20detail&role=detail
Content-Type: image/webp
X-Ayra-Session: admin

<raw file bytes>
```

```json
{
  "success": true,
  "data": {
    "media": {
      "productId": "fixture-ring",
      "productName": "Fixture Ring",
      "productStatus": "active",
      "images": [
        {
          "id": "9836a63d974a6b4dfc53c93e997fe2a04d15cc63673af757a4f2809b6d73d6d8f",
          "url": "https://media.example.test/ring.webp",
          "alt": "Ring detail",
          "role": "detail"
        }
      ]
    }
  },
  "requestId": "example"
}
```

- The list paginates products, with a maximum of 24 gallery images per group. Image IDs are opaque 64-character lowercase hex derived from the exact URL and scoped by the product in each route. Use current IDs from the response.
- Upload and replacement require alt text in the query. Submit one raw JPEG, PNG or WebP, with the matching `image/jpeg`, `image/png` or `image/webp` Content-Type and a maximum of 3 MiB. The backend checks the file signature, and Cloudinary validates the image format during upload. The API accepts up to 12 upload requests per IP per minute per backend instance, subject to the existing general API rate limit.
- A live product must retain a primary. Promote a different image before demoting or removing the sole primary. Use PUT to replace that primary in place. Existing duplicate URL references must be resolved through the product gallery PATCH before editing that URL individually. Archived product galleries are read-only.
- Removal and replacement change the product reference transactionally. Shared references remain usable because provider assets are retained. If the provider accepts a file and MongoDB rejects or cannot complete the gallery change, a retained unlinked upload is possible under the `ayra-adm02/` public-ID prefix. Provider deletion, orphan reclamation, storage quotas, approved asset retention and non-product media workflows need owner decisions. Variant galleries are available through the variant read and PATCH endpoints. The grouped view covers product-level galleries.

## Inventory

| Method and path                          | Contract                                                                                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| GET `/inventory`                         | 200 inventory `items[]` ordered by variant public ID. Supports pagination, `status` for variant lifecycle, `productId`, and `stock`. |
| GET `/inventory/:variantId`              | 200 `data.inventory`                                                                                                                 |
| POST `/inventory/:variantId/adjustments` | 200 `data.inventory` on the existing adjustment response shape.                                                                      |

Read example

```json
{
  "success": true,
  "data": {
    "inventory": {
      "variantId": "fixture-ring-size-7",
      "productId": "fixture-ring",
      "productName": "Fixture Ring",
      "sku": "RING-7",
      "options": { "size": "7" },
      "initialized": true,
      "availableStock": 2,
      "reservedStock": 1,
      "totalStock": 3,
      "stockStatus": "in_stock",
      "lowStockThreshold": 3,
      "lowStock": true,
      "updatedAt": "2026-12-13T12:00:00.000Z",
      "lastAdjustment": null,
      "saleEnabled": false,
      "variantStatus": "active"
    }
  },
  "requestId": "example"
}
```

`stock=low_stock` means initialized and 1–3 units available. `stock=out_of_stock` means initialized with zero available. `stock=in_stock` includes all positive available values including low stock. `stock=uninitialized` explicitly selects variants without a stock document. The existing `stockStatus` field is `in_stock` or `out_of_stock`. Use `initialized` and `lowStock` to surface all states. A missing inventory record returns its legacy zero values and `initialized:false`. Missing required storage is a request failure.

```http
POST /api/v1/admin/inventory/fixture-ring-size-7/adjustments
Content-Type: application/json
Idempotency-Key: inventory-op-0001

{"delta":3,"reason":"Counted three units at intake"}
```

Use a nonzero signed safe integer delta, a reason of 1–300 trimmed characters and an 8–128 character key from `[A-Za-z0-9._:-]`. Underflow and overflow return `STOCK_CONFLICT` (409). The actor-scoped key replays the same committed quantities for seven days while its receipt exists. A different variant, reason or delta for an existing key is a conflict. After mutation, refetch the row for product and variant labels. Reserved units change through reservation workflows only.

## Store settings

| Method and path                     | Contract                                                                                              |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| GET `/settings`                     | 200 `data.settings` with general settings, capability readiness and existing commerce flags.          |
| PATCH `/settings/general`           | 200 `data.general`, body contains `expectedRevision` and at least one of `displayName` or `timezone`. |
| POST `/settings/proposals/validate` | 200 `data.validation` for a valid strict proposal. This endpoint performs validation only.            |

```json
{ "expectedRevision": 0, "displayName": "AYRA — Artificial Jewellery", "timezone": "Asia/Kolkata" }
```

```json
{
  "success": true,
  "data": {
    "settings": {
      "general": {
        "revision": 1,
        "displayName": "AYRA — Artificial Jewellery",
        "timezone": "Asia/Kolkata",
        "market": "IN",
        "currency": "INR",
        "updatedAt": "2026-12-13T12:00:00.000Z"
      },
      "readiness": {
        "payments": "pending",
        "shipping": "pending",
        "taxes": "pending",
        "checkout": "disabled",
        "notifications": "pending",
        "security": "available",
        "policies": "pending",
        "cloudinaryUploads": "unavailable"
      },
      "commercialPurchasingEnabled": false,
      "codEnabled": false,
      "guestCheckoutPreference": true
    }
  },
  "requestId": "example"
}
```

General settings are admin-only metadata. Display name is trimmed, 1–180 characters, or null to restore the approved default. Time zone is a recognized IANA name or null to clear. Revision starts at 0. Reuse the returned revision for the next write. Stale revisions produce 409 `SETTINGS_CONFLICT`. A successful change atomically records the revision, actor, changed field names and timestamp. Market, currency and guest checkout preference are read-only. `cloudinaryUploads: "configured"` means the local configuration gates pass. Provider access is verified only by an upload attempt.

The strict validation-only envelope is `{"section":"payments","proposal":{"provider":"fixture-pay","currency":"INR","codRequested":false}}`. It returns `{"success":true,"data":{"validation":{"section":"payments","valid":true,"persisted":false}},"requestId":"example"}`. Proposal keys, provider names, event names and revision references use lower-case identifiers up to 64 characters. All listed proposal fields are required for that section.

| Section         | Proposal fields                                                                                                                                                                                                              |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `payments`      | `provider` key, `currency:"INR"`, `codRequested` boolean                                                                                                                                                                     |
| `shipping`      | `currency:"INR"` and 1–20 `zones`, each with a unique `key`, 1–100 distinct six-digit Indian `postalCodes`, integer `ratePaise ≥ 0`, and integer `deliveryDays:{minimum,maximum}` within 0–365 with maximum at least minimum |
| `taxes`         | `registrationId` with GSTIN syntax or null, `priceTreatment:"inclusive" \| "exclusive"`, and `invoicePrefix` (1–16 letters, digits, slash or hyphen) or null                                                                 |
| `notifications` | `provider` key, `senderEmail` up to 254 characters, and 1–20 unique `events` keys                                                                                                                                            |
| `checkout`      | Integer `reservationMinutes` in 1–1440                                                                                                                                                                                       |
| `policies`      | `key` from `shipping`, `returns`, `privacy`, `terms`, `cancellation`, `refunds` and `revisionReference` key                                                                                                                  |

Validation confirms payload shape only. Provider provisioning, serviceability, tax registration and amounts, notification delivery, staff management, policy publishing, legal name, support details and business address have no approved editable live contract. Commercial purchasing, payment execution, COD and refunds remain disabled.

## Existing administrator dashboard and orders

- `GET /dashboard/summary` is the ADM-01 contract. Render `orders.available` and `orders.scope`, and treat missing sandbox storage and live sales as distinct unavailable states. [Dashboard API and response example](./ADM01_DASHBOARD_API_CONTRACT.md)
- `GET /orders` and `GET /orders/:id` are the existing order reads. List filters are exact UUID `id`, `orderState`, `paymentState`, `fulfilmentState`, `reservationState` and boolean-string `reconciliationRequired`, with standard pagination. List omits contact and shipping address, which are confined to order detail. Use the order's `sandbox` flag to label fixtures. [Order contracts, response and lifecycle details](./PHASE17_API_CONTRACT.md)
- Existing sandbox mutations are `POST /orders/reservations/expire` and `POST /orders/:id/{reconcile,fulfilment,cancellation,refund-request}`. All accept empty JSON or no body except fulfilment, which takes `{"action":"prepare"}`, `{"action":"ship","carrierReference":"fixture-carrier","trackingReference":"fixture-tracking"}` or `{"action":"deliver"}`. Running-service commerce mutations return 503. [Sandbox and production availability](./PHASE17_API_CONTRACT.md)
