# Safe Supabase migration plan for AZA MARKET

Status: planning only. Prepared from the read-only `public` schema audit dated 2026-12-09 and the current isolated `aza_app` baseline.

**This document is not an executable migration.** It deliberately contains no SQL that changes the live project. Do not run the baseline migration against `public`, do not switch the application connection, and do not delete or rename existing tables.

## 1. Current facts

The audited live `public` schema returned five tables: `categories`, `customers`, `products`, `orders`, and `order_items`. All five have RLS enabled. Only categories and products have visible SELECT policies. The five primary-key columns are BIGINT and the audit reported no column defaults for their IDs. The `adjust_stock(p_product uuid, ...)` function does not match the BIGINT product key.

The app's isolated PostgreSQL baseline lives in schema `aza_app` and is intentionally separate. Its repositories are asynchronous, while the live Express application still uses synchronous SQLite. Therefore schema work alone cannot connect the application.

## 2. Proposed field mapping (subject to data profiling)

| Existing public source | Intended aza_app target | Mapping / unresolved issue |
| --- | --- | --- |
| `categories.id` | `aza_app.categories.id` | Preserve IDs. `name` may populate `name_ar` only after confirming language; do not invent French names, slug, icon, image or sort order. |
| `customers.id` | `aza_app.users.id` | **Blocked pending identity/auth decision.** Customer rows have no password hash or role. Do not create login-capable users or fabricate credentials. Decide whether these remain customer contact records or are linked to Supabase Auth identities. |
| `customers.full_name,email,phone,address` | user/customer identity fields and order snapshots | Preserve original values. Normalize email only after duplicate/case-collision analysis. Country default `Germany` must not overwrite existing country values; Morocco default is a separate reviewed change. |
| `products.id` | `aza_app.products.id` | Preserve IDs. Confirm no values exceed JavaScript safe integer range before application code treats IDs as Number. |
| `products.name,description,price,image_url,category_id,stock,active,created_at` | `aza_app.products.name_ar,description,selling_price,image,category_id,stock,active,created_at` | `name_ar` is provisional until language is confirmed. Keep original source values in a migration staging/export. Missing SKU, barcode, purchase price, unit, reserved, threshold, expiry and updated_at need explicit safe defaults or later data entry; never invent commercial values. |
| `orders.id` | `aza_app.orders.id` | Preserve IDs. |
| `orders.customer_id` | `aza_app.orders.user_id` | Only after a verified customer-to-user mapping; otherwise keep the source customer relation in staging and populate customer snapshot fields without assigning an account. |
| `orders.total,status,created_at` | `aza_app.orders.total,status,created_at` | Preserve total and timestamp. Define a reviewed status translation; do not assume source lowercase statuses equal app uppercase lifecycle values. |
| `order_items.id,order_id,product_id,quantity,unit_price` | `aza_app.order_items.id,order_id,product_id,quantity_ordered,price_snapshot` | Preserve IDs and references. `quantity` is integer in source; fractional weights cannot be recovered. Snapshot name/unit/cost require an explicit policy; historical cost must not be fabricated. |

The remaining application domains have no source tables in the audit: sessions, order events, notifications, stock movements, suppliers, purchases, supplier payments, sales/POS, returns, customer payments and expenses. They require either a separate import source or to start empty after explicit owner approval. They must not be populated with fabricated history.

## 3. Pre-migration checks (read-only)

Before writing migration SQL, collect:
- row counts for each of the five source tables;
- duplicate emails after lowercasing, orphaned foreign keys, null/empty customer contacts, invalid statuses, negative or implausible prices/stock, and order totals compared with item totals;
- maximum IDs and any sequences, identity properties, triggers or insert workflows not visible in the schema audit;
- exact definitions and grants for `adjust_stock`, all other RPCs, and RLS policies/grants;
- whether any real customers/orders exist and whether the project is used by a live frontend.

Export a backup and verify it can be read before any DDL/DML. Do not share connection strings, passwords, JWTs or service-role keys.

## 4. Required design decisions

1. **Identity:** decide whether Supabase Auth is the login authority or whether the app keeps its own password/session model. Never map customers to authenticated users without proof of identity and a secure credential reset flow.
2. **IDs:** preserve existing BIGINT IDs and establish safe identity/sequence behavior only after checking current inserts, triggers and maximum IDs. Resolve UUID-vs-BIGINT RPC signatures by replacing/overloading the RPC only after all callers are identified and tested.
3. **RLS:** design least-privilege policies for customer-owned rows and staff/admin operations. Test anon, authenticated customer A, customer B, and staff/admin roles. No broad `USING (true)` write policy. Never place a service-role key in browser code.
4. **Historical records:** preserve order/customer/product snapshots. Do not derive historic cost, fractional weight, approval state, or payment state from current product data unless the business explicitly accepts that limitation.
5. **Morocco settings:** use MAD and Africa/Casablanca in application configuration. Change country defaults only after checking existing customer data; defaults affect future rows, not historical values.

## 5. Safe execution sequence

- **Phase 0 — preserve:** export the current project and verify the export; keep SQLite production behavior unchanged.
- **Phase 1 — profile:** run read-only data-quality queries and confirm auth, RLS, IDs, RPCs and existing data.
- **Phase 2 — disposable rehearsal:** create a separate test project/schema, build a reviewed migration, import a copy, compare row counts/checksums/foreign keys and test rollback.
- **Phase 3 — application parity:** finish async PostgreSQL route/service integration and test catalog, checkout, reservations, weight approval, POS, suppliers, purchases, expenses and reports against PostgreSQL.
- **Phase 4 — security and concurrency:** run RLS role-matrix tests and concurrent stock/order tests; verify no cross-customer access.
- **Phase 5 — cutover:** only with a fresh backup, measured downtime/consistency plan, rollback procedure and explicit owner approval. Do not merge to `main` or deploy without that approval.

## 6. Current release gate

The live `public` schema is not ready for direct application use. Keep the SQLite path active. The isolated PostgreSQL adapter/repositories and CI passing do not prove live Supabase connectivity or security. The next implementation task is read-only data profiling and an auth/RLS design, not a production migration.


## 7. Confirmed read-only profile (2026-12-09)

The owner confirmed that the only existing product row is test data. The latest read-only profile returned:
- categories: 0
- customers: 0
- products: 1 (maximum ID: 1; owner confirmed it is test data)
- orders: 0
- order_items: 0
- duplicate customer emails: none
- orphaned or null order-item links: 0
- orders with item-total mismatches: none
- order status distribution: empty

This confirms that the audited public schema contains no customer or order history to migrate at this time. The test product is not a production catalog item and must not be treated as approved business data. Do not delete it or alter the live schema as part of this documentation update; any cleanup can be considered later, after an export and explicit approval.

The read-only profile query and the migration-plan documentation both passed the repository CI workflow on `fix-project-paths` (runs #77 and #76 respectively). This validates repository CI only; it does not validate a live Supabase application connection.
