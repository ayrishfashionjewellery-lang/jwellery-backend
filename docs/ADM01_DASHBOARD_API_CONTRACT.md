# ADM-01 dashboard API contract

`GET /api/v1/admin/dashboard/summary` accepts no query parameters. Use the existing same-origin admin API adapter and administrator session. Do not pass credentials manually. The endpoint sends `Cache-Control: no-store` and uses the existing catalogue authorization and origin checks.

```http
GET /api/v1/admin/dashboard/summary
Accept: application/json
X-Ayra-Session: admin
```

Illustrative response, using synthetic values

```json
{
  "success": true,
  "data": {
    "summary": {
      "products": { "total": 24, "active": 16, "draft": 7, "archived": 1 },
      "taxonomy": { "categories": 4, "collections": 1 },
      "customers": { "total": 1 },
      "orders": {
        "available": true,
        "scope": "sandbox",
        "total": 7,
        "pending": 3,
        "recent": [
          {
            "id": "order-id",
            "placedAt": "2026-01-07T00:00:00.000Z",
            "orderState": "confirmed",
            "paymentState": "pending",
            "fulfilmentState": "unfulfilled"
          }
        ]
      },
      "inventory": {
        "lowStockVariants": 1,
        "outOfStockVariants": 1,
        "uninitializedVariants": 1,
        "lowStockThreshold": 3
      },
      "attention": [
        {
          "publicId": "fixture-product",
          "name": "Fixture product",
          "status": "draft",
          "reason": "DRAFT"
        }
      ],
      "sales": { "available": false, "reason": "COMMERCIAL_PURCHASING_DISABLED" }
    }
  },
  "requestId": "request-id"
}
```

| Field                  | Scope                                                                                                                                                                                                                         |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `products`             | All administrator-visible products grouped by lifecycle. Total includes active, draft and archived products.                                                                                                                  |
| `taxonomy.categories`  | Root categories across all lifecycle states, matching the existing administrator category list.                                                                                                                               |
| `taxonomy.collections` | All collections across lifecycle states.                                                                                                                                                                                      |
| `customers.total`      | All customer-role accounts across account states. Administrators are excluded.                                                                                                                                                |
| `orders`               | Sandbox order records only. Pending means `awaiting_payment`. Recent returns up to five rows ordered by placement time descending and public ID ascending. Contact, address, owner identifiers and monetary data are omitted. |
| `inventory`            | Active variants of active products, including sale-disabled variants. Low stock is initialized available stock from 1 through 3. Out of stock is initialized available stock of 0. Missing stock rows are counted separately. |
| `attention`            | Up to five draft products or active products without a primary image reference, sorted by updated time descending and public ID ascending. Reasons are `DRAFT` and `MISSING_PRIMARY_IMAGE`.                                   |
| `sales`                | Commercial purchasing is disabled. No sales, revenue or payment totals are returned.                                                                                                                                          |

An initialized empty order collection returns zero counts and an empty recent list. A missing order collection returns `available: false` and `null` for total, pending and recent. A missing required collection, database outage or timeout fails the request. Display a retriable error state. Signed-out requests return `401`; a disallowed origin returns `403`; unexpected query fields return `400`.

The commercial order and sales cards should remain unavailable while sales are disabled. The `orders` section always has `scope: "sandbox"`. Use its totals and recent rows only in a view explicitly labeled sandbox. In that view, `pending` means awaiting payment. The API has no combined awaiting-payment and awaiting-dispatch count. Keep low, out-of-stock and uninitialized stock counts distinct unless the card explicitly labels a combined total.

Antigravity should read the response from `payload.data.summary`, show a placeholder while the request loads, and display a numeric zero only from a validated response. Show unavailable sections without zero-valued placeholders. Existing admin catalogue, inventory and order endpoints remain available. The new route exists only on this local backend branch until separately deployed.
