# Supabase public schema audit — 2026-12-09

Source: the read-only result of `supabase/schema-audit.sql`, run in the AZA MARKET Supabase project on 2026-12-09 at 11:00:42 UTC. This document records only the returned `public` schema. It does not describe the isolated `aza_app` baseline.

## Observed public tables

The audit returned exactly five tables:

- `categories`
- `customers`
- `order_items`
- `orders`
- `products`

It did not return the previously expected `profiles`, `suppliers`, `stock_movements`, `expenses`, or `audit_log` tables. Confirm project/environment before any migration or data movement.

## Important findings

1. **No generated ID defaults shown:** `id` on all five audited tables is `bigint NOT NULL` with `default: null`. Inserts that omit IDs will fail unless identity/sequence behavior is added. Do not assume the primary key creates IDs automatically.
2. **Product RPC type mismatch:** `products.id` is bigint, but the existing `adjust_stock(p_product uuid, ...)` function accepts a UUID. Its parameter cannot directly identify the audited product key.
3. **RLS access gap:** RLS is enabled on all five tables. Only `categories` and `products` have visible SELECT policies. No policies were returned for `customers`, `orders`, or `order_items`; ordinary API roles therefore have no table policy granting access. Do not weaken RLS or expose service-role credentials as a workaround.
4. **Order data is incomplete for the current application:** audited `orders` contains only customer_id, total, status, created_at; audited `order_items` contains only order_id, product_id, quantity, unit_price. The app requires additional order lifecycle, fulfillment, payment, QR, price-approval, item snapshot and actual-weight fields.
5. **Product data is incomplete:** audited `products` has name, description, price, image_url, category_id, stock, active and created_at. The app also needs SKU/barcode, Arabic/French names, purchase price, unit, reserved stock, low-stock threshold, expiry and updated timestamp.
6. **Category model differs:** public `categories` has only name and created_at, while the app schema also uses localized names, slug, icon, image, ordering and active state.
7. **Customer defaults need correction:** `customers.country` defaults to `Germany`; AZA MARKET is configured for Morocco. Review existing values and change the default only as part of a reviewed migration.
8. **Missing application domains:** no suppliers, purchases, supplier payments, stock movements, sales/POS, returns, customer payments, expenses, notifications, sessions, or application users tables appeared in this audit.

## Safe mapping decision

The audited `public` schema is not compatible with the current SQLite application or the isolated `aza_app` PostgreSQL baseline. It must not be connected to the Express app as-is.

Keep the current SQLite runtime unchanged. Do not run the isolated baseline on the existing project, drop/rename public tables, or copy production data yet. First prepare a reviewed migration plan that preserves existing rows, adds identity/default behavior safely, reconciles customer/auth ownership, defines least-privilege RLS policies, and resolves the bigint/UUID RPC mismatch. Test it in a disposable Supabase project before any production change.

## CI and implementation boundary

The PostgreSQL adapter and repositories are still isolated from Express routes. A successful test run for them does not mean Supabase is connected. Any production switch remains blocked until async route migration, auth/RLS tests, transactional concurrency tests, backup/export rehearsal and rollback are complete.
