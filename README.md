# Shopify Catalog, Price & Stock Change Monitor

Track what changes in any public Shopify store: **new products, removed products, price changes, sale (compare-at price) changes, back-in-stock and out-of-stock variants**.

Add one or more Shopify store URLs, run the Actor once to save a baseline, then schedule it (hourly or daily). Every later run compares the live catalog with the snapshot from the previous run and outputs only the differences, as clean structured records that are easy to filter, export, send to a webhook, or hand to an AI agent.

No Shopify app, no login, no store credentials. The Actor reads each store's public `/products.json` catalog over plain HTTP.

## Who it is for

- **DTC operators** watching competitor launches, discounts and restocks.
- **Competitive and pricing analysts** who need a repeatable feed of price moves instead of manual checks.
- **Agencies** monitoring client and competitor stores on a schedule.
- **AI agents** calling the Actor through the Apify MCP server, which can read the output field descriptions and pick up only new changes.

## What it detects

| Event | Meaning |
| --- | --- |
| `new_product` | A product ID that was not in the previous snapshot |
| `removed_product` | A product ID from the previous snapshot that is gone |
| `price_changed` | A variant price changed; includes `oldPrice`, `newPrice`, `priceDelta`, `priceDeltaPct` |
| `compare_at_price_changed` | A variant compare-at price changed; `compareAtChange` is `sale_started`, `sale_ended` or `sale_updated` |
| `back_in_stock` | A variant went from unavailable to available |
| `out_of_stock` | A variant went from available to unavailable |
| `baseline_created` | First successful run for a store; the snapshot was saved, no changes are reported yet |
| `store_error` | A store could not be checked (`rate_limited`, `not_shopify` or `error`); never charged |

Use the **Change types to report** input to subscribe only to what you need, for example only `price_drop`, or only stock changes (`back_in_stock`, `out_of_stock`). Filtered-out changes are not written and not charged.

## Input

```json
{
  "storeUrls": ["https://www.allbirds.com", "gymshark.com"],
  "eventTypes": [],
  "maxProductsPerStore": 1000,
  "requestDelayMs": 350,
  "snapshotStoreName": "shopify-catalog-snapshots",
  "emitBaselineProducts": false,
  "resetSnapshots": false
}
```

| Field | Default | Description |
| --- | --- | --- |
| `storeUrls` | required | Store domains, homepages or product URLs. Only the domain is used. Duplicates are removed. |
| `eventTypes` | all | Any of `new_product`, `removed_product`, `price_changed`, `price_drop`, `price_increase`, `compare_at_price_changed`, `back_in_stock`, `out_of_stock`. |
| `maxProductsPerStore` | 1000 | 1 to 10000. Catalogs are read 250 products per page. |
| `requestDelayMs` | 350 | Polite delay between pages of the same store. |
| `snapshotStoreName` | `shopify-catalog-snapshots` | Named key-value store holding the last snapshot of each store. Use different names for independent monitors. |
| `emitBaselineProducts` | false | On a baseline run, also output one `baseline_product` record per product (not charged as changes). |
| `resetSnapshots` | false | Ignore stored snapshots and start a new baseline. |

## Output examples

Price change:

```json
{
  "eventType": "price_changed",
  "store": "www.allbirds.com",
  "productId": "4373801730192",
  "handle": "womens-tree-breezers",
  "title": "Women's Tree Breezer - Navy Night (Dark Navy Sole)",
  "vendor": "Allbirds",
  "productType": "Shoes",
  "url": "https://www.allbirds.com/products/womens-tree-breezers",
  "variantId": "31338061430928",
  "variantTitle": "5",
  "sku": "TB1WNNT050",
  "oldPrice": "110.00",
  "newPrice": "105.00",
  "priceDelta": -5,
  "priceDeltaPct": -4.55,
  "detectedAt": "2026-12-31T05:24:00.969Z"
}
```

Compare-at price change (sale started):

```json
{
  "eventType": "compare_at_price_changed",
  "store": "example-store.com",
  "productId": "1001",
  "handle": "linen-shirt",
  "title": "Linen Shirt",
  "url": "https://example-store.com/products/linen-shirt",
  "variantId": "2001",
  "variantTitle": "M",
  "sku": "LS-M",
  "oldCompareAtPrice": null,
  "newCompareAtPrice": "89.00",
  "compareAtChange": "sale_started",
  "newPrice": "69.00",
  "detectedAt": "2026-12-31T06:00:00.000Z"
}
```

Stock change:

```json
{
  "eventType": "out_of_stock",
  "store": "example-store.com",
  "productId": "1001",
  "handle": "linen-shirt",
  "title": "Linen Shirt",
  "url": "https://example-store.com/products/linen-shirt",
  "variantId": "2002",
  "variantTitle": "L",
  "sku": "LS-L",
  "oldAvailable": true,
  "newAvailable": false,
  "newPrice": "69.00",
  "detectedAt": "2026-12-31T06:00:00.000Z"
}
```

`back_in_stock` has the same shape with `oldAvailable: false` and `newAvailable: true`.

New or removed product (includes the variant list at detection time):

```json
{
  "eventType": "new_product",
  "store": "example-store.com",
  "productId": "1003",
  "handle": "wool-scarf",
  "title": "Wool Scarf",
  "url": "https://example-store.com/products/wool-scarf",
  "variantId": null,
  "newPrice": "42.00",
  "variants": [
    { "id": "3001", "sku": "WS-1", "title": "Default Title", "price": "42.00", "compareAtPrice": null, "available": true }
  ],
  "detectedAt": "2026-12-31T06:00:00.000Z"
}
```

Baseline:

```json
{
  "eventType": "baseline_created",
  "store": "allbirds.com",
  "finalHost": "www.allbirds.com",
  "productCount": 324,
  "variantCount": 3651,
  "truncated": false,
  "snapshotKey": "allbirds.com",
  "detectedAt": "2026-12-31T05:23:54.000Z"
}
```

Store error:

```json
{
  "eventType": "store_error",
  "store": "example.com",
  "input": "https://example.com",
  "status": "not_shopify",
  "httpStatus": 404,
  "message": "HTTP 404 from /products.json",
  "detectedAt": "2026-12-31T05:24:01.107Z"
}
```

Each run also writes a `RUN_SUMMARY` record to the default key-value store with `storesChecked`, `storesRateLimited`, `storesNotShopify`, `storesFailed`, `baselineStores`, `changesDetected`, `changesByType`, `chargedEvents`, `chargeLimitReached` and a per-store status list.

## Scheduled daily monitoring

1. Create a [task](https://docs.apify.com/platform/actors/running/tasks) with your store list.
2. In Apify Console, open **Schedules**, create a schedule (for example daily at 06:00), and add the task.
3. Optionally add a webhook on the run succeeding, or use an integration (Google Sheets, Slack, Make, Zapier) to forward the dataset.

The first scheduled run creates the baseline. From the second run on, the dataset contains only changes since the previous run. Snapshots are stored per hostname in the named key-value store, so they persist across runs.

## Pricing (pay per event)

| Event | Price | When it is charged |
| --- | --- | --- |
| `store-checked` | $0.01 | Once per store whose catalog was fetched successfully, including the baseline run |
| `change-detected` | $0.003 | Once per change record written to the dataset |

- Stores that are rate-limited, are not Shopify, are blocked, or fail are **not charged**.
- `baseline_created`, `baseline_product` and `store_error` records are **not charged** as changes.
- Example: 20 stores checked daily for 30 days is 600 store checks = $6.00, plus $0.003 per detected change.
- If you set a maximum cost per run, the Actor stops before exceeding it. If the limit is reached while writing changes, the previous snapshot is kept, so the remaining changes are reported on the next run instead of being lost.

## Behavior and limits

- **Rate limits.** Shopify sometimes rate-limits `/products.json` (HTTP 429), and this can depend on the region of the requesting server. The Actor retries HTTP 429 and 5xx responses up to 3 times with jittered exponential backoff and respects `Retry-After`. If the store is still limited, it is reported as `rate_limited`, not charged, and the stored snapshot is left unchanged.
- **Partial failures.** If a later page fails, no partial snapshot is saved, so the next successful run compares against the last complete snapshot.
- **Large catalogs.** If a catalog is larger than `maxProductsPerStore`, the snapshot is marked `truncated` and `new_product` / `removed_product` events are suppressed for that store, because products outside the captured window would otherwise look new or removed. Price, sale and stock changes are still reported. Raise `maxProductsPerStore` (up to 10000) to cover the full catalog.
- **Variants added to or removed from an existing product** are not reported as separate events.
- **Availability** is the `available` flag exposed by `/products.json`; it does not include inventory quantities.
- **Safety.** Only public `http`/`https` hosts are fetched. Localhost, private, loopback and link-local addresses are blocked, including hosts that resolve to them and redirects to them.
- Password-protected storefronts and sites without a public `/products.json` are reported as `not_shopify`.

## Use with AI agents (MCP)

The Actor can be used through the [Apify MCP server](https://docs.apify.com/platform/integrations/mcp). The dataset schema describes every output field, so an agent can request, for example, only price drops for a list of competitor stores and summarize them.
