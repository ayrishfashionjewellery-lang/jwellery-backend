# ADM-02 catalogue and inventory API contract

Paths below are relative to `/api/v1`. Use the same-origin administrator API adapter with the existing session and `X-Ayra-Session: admin`. Mutations require the trusted admin origin and initialized catalogue-write storage. Validation failures return `400`, session failures `401`, access failures `403`, missing records `404`, lifecycle or stock conflicts `409`, and unavailable storage `503`.

| Workflow                 | Endpoint and behavior                                                                                                                                                                                                                                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Browse products          | `GET /admin/products?page=1&pageSize=12&status=draft`. Status is optional and accepts `draft`, `active` or `archived`. Rows are ordered by public ID. Total count is `meta.totalItems`; page is bounded by 50 and page size by 48.                                                                                                                           |
| Create and edit products | `POST /admin/products` creates a draft and returns `201` with `data.product`. `GET/PATCH /admin/products/:id` uses the returned public ID. A create needs `slug`, `name`, `description` and the root `category` slug.                                                                                                                                        |
| Assign taxonomy          | Product create/patch accepts root `category`, a child `subcategory` slug or null, and up to 24 distinct `collections` slugs. Admin category, nested subcategory and collection endpoints expose the available records. Assignment respects parent and archive rules.                                                                                         |
| Create and edit variants | `GET/POST /admin/products/:id/variants` and `GET/PATCH /admin/products/:id/variants/:variantId`. Create needs integer `pricePaise` of at least zero and accepts `currency: "INR"`, SKU, options and images. New variants start as drafts with sale disabled. Up to 48 variants per product.                                                                  |
| Manage prices            | Patch the variant with integer `pricePaise`. Format rupees in the UI and send paise. Product creation has no independent price field.                                                                                                                                                                                                                        |
| Publish and archive      | Patch product or variant `status` with `active` or `archived`. Publishing requires valid active taxonomy, an approved primary product image and an active priced variant. An active product must retain an active variant. Archived records are read-only.                                                                                                   |
| View and adjust stock    | `GET /admin/inventory?page=1&pageSize=48&status=active` or `GET /admin/inventory/:variantId`. `POST /admin/inventory/:variantId/adjustments` takes a nonzero integer `delta`, a trimmed `reason` of 1–300 characters and an `Idempotency-Key` of 8–128 characters from letters, digits, dot, underscore, colon or hyphen. One key identifies one adjustment. |
| Manage photography       | Product and variant patches accept an `images` array of up to 24 URL records. Each includes an approved HTTPS `url`, nonempty `alt`, and optional `role` from `primary`, `alternate`, `detail`, `scale`, `other`. This updates media references.                                                                                                             |
| Read sale and lifecycle  | Inventory list and detail reads now include `saleEnabled` and `variantStatus` from the variant record. The existing variant detail continues to expose `saleEnabled` and `status`.                                                                                                                                                                           |

Examples use synthetic identifiers

```http
POST /api/v1/admin/products
Content-Type: application/json

{"slug":"fixture-ring","name":"Fixture Ring","description":"Sample listing","category":"rings","collections":[]}
```

```http
GET /api/v1/admin/inventory/fixture-ring-variant
```

```json
{
  "success": true,
  "data": {
    "inventory": {
      "variantId": "fixture-ring-variant",
      "productId": "fixture-ring",
      "initialized": false,
      "availableStock": 0,
      "reservedStock": 0,
      "totalStock": 0,
      "stockStatus": "out_of_stock",
      "updatedAt": null,
      "lastAdjustment": null,
      "saleEnabled": false,
      "variantStatus": "draft"
    }
  },
  "requestId": "request-id"
}
```

`saleEnabled` is the stored variant setting and defaults to false for legacy records that omit it. `variantStatus` is `draft`, `active`, `archived` or null when a legacy record lacks status. Display lifecycle and stock separately. If `initialized` is false, display stock as uninitialized. The adjustment response preserves its existing stock-only shape and safe replay behavior. After adjusting, refresh the inventory read or preserve the previously read variant metadata in the UI. The server rejects stock underflow and overflow and keeps reserved stock separate.

```http
POST /api/v1/admin/inventory/fixture-ring-variant/adjustments
Idempotency-Key: inventory-op-0001
Content-Type: application/json

{"delta":3,"reason":"Counted three units at intake"}
```

## Gaps and reference comparison

- SV Hub has administrator product search, filters and sorting on its listing endpoint, editing by ID or slug, safe deactivation and an inventory quantity update. AYRA administrator lists currently accept pagination and lifecycle filters only. AYRA public search supports text, taxonomy and price sorting for published items. Label that scope explicitly. Do not filter one admin page and present its result as a full catalogue search. [SV Hub admin routes](https://github.com/sgveerasinfo-art/svhub-backend/blob/5690b67c949f277fd0068e161395852a265065f2/src/routes/adminProducts.js)
- AYRA uses separate immutable product and variant IDs and signed stock deltas with replay protection. Reuse these endpoints in the guided editor. The SV Hub flow groups these operations in a product-oriented form. [SV Hub administrator store](https://github.com/sgveerasinfo-art/svhub-frontend/blob/f26bae22a5b4f1d8c4645911c6be46528929d8cb/src/context/AdminStore.jsx)
- There is no atomic duplication, full administrator search across lifecycle states, cross-SKU inventory search, or upload/media-management API in the current AYRA surface. Keep those unavailable in the simplified UI or request a scoped backend follow-up. Do not copy public IDs, SKUs, inventory balances, sale flags or publication status into a duplicate.
