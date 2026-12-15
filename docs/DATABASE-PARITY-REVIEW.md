# AZA MARKET database parity review

Reviewed on 2026-12-09 against:
- `database.js` (current SQLite schema)
- `supabase/migrations/202612090001_aza_app_baseline.sql` (isolated PostgreSQL baseline)
- `supabase/schema-audit.sql` (read-only audit of the existing Supabase `public` schema)

## Current architecture

The Express application still imports the synchronous SQLite database from `database.js`. The PostgreSQL adapter and repositories are separate modules and are not connected to the server routes. The baseline creates `aza_app`; it does not migrate or replace the existing Supabase `public` tables.

## Table coverage

The SQLite schema and isolated `aza_app` baseline cover the same 18 core application tables:

`users`, `sessions`, `categories`, `products`, `orders`, `order_items`, `order_events`, `notifications`, `stock_movements`, `suppliers`, `purchases`, `purchase_items`, `supplier_payments`, `sales`, `sale_items`, `sale_returns`, `customer_payments`, and `expenses`.

The isolated PostgreSQL baseline additionally defines `aza_app.audit_log`; SQLite currently has no equivalent audit table.

The latest user-provided read-only profile on 2026-12-09 confirms five tables in the existing Supabase `public` schema: `categories`, `customers`, `products`, `orders`, and `order_items`. The profile found 1 product row (confirmed as test data), zero customers/orders/order_items/categories, no orphaned links, and no order-total mismatches. This public schema is separate and materially smaller than the app schema. RLS is enabled on all five tables; only categories and active products have visible SELECT policies, while customers, orders, and order_items have no visible policies. The `customers.country` default was reported as Germany and requires review before new production records are created. A public `adjust_stock(p_product uuid, ...)` function was also reported, which does not match the bigint product IDs. These facts do not authorize deletion or alteration; the test product remains untouched.

## Confirmed differences and migration risks

1. **Synchronous versus asynchronous access:** current routes and services call synchronous better-sqlite3 APIs. PostgreSQL repositories return promises. Switching the connection alone is unsafe; route/service call chains need an explicit async migration.
2. **Numeric precision:** SQLite uses floating-point `REAL`; PostgreSQL uses fixed-precision `NUMERIC`. All values returned by PostgreSQL that participate in arithmetic must be normalized deliberately. Monetary values should remain decimal-safe; stock quantities need their 3-decimal scale preserved.
3. **Boolean representation:** SQLite stores flags as integer values (0/1); PostgreSQL returns booleans. Templates and business logic must not assume the old representation.
4. **Date representation:** SQLite currently stores many timestamps as text produced by `datetime('now')`; PostgreSQL uses `TIMESTAMPTZ` and `DATE`. Formatting, comparisons, JSON serialization, and date-only filters need explicit normalization and timezone tests.
5. **Email uniqueness:** SQLite declares `email TEXT UNIQUE COLLATE NOCASE`; PostgreSQL's ordinary `UNIQUE(email)` is case-sensitive. Before moving authentication, normalize email consistently and enforce case-insensitive uniqueness in PostgreSQL (for example, a unique index on `lower(email)`).
6. **Audit log:** the isolated PostgreSQL baseline includes `aza_app.audit_log`; SQLite has no equivalent table, and the latest five-table Supabase public profile did not show an `audit_log` table. Treat the PostgreSQL audit log as a new isolated application capability until a deliberate migration mapping is approved.
7. **IDs and driver behavior:** SQLite IDs are integers and better-sqlite3 returns numeric insert IDs; PostgreSQL uses BIGINT identity columns. The `pg` driver may return BIGINT values as strings. Normalize IDs safely and never silently round values outside JavaScript's safe-integer range.
8. **Runtime dependency:** `package.json` currently does not include the PostgreSQL `pg` driver, and there is no production pool factory. Do not enable PostgreSQL mode until the dependency, pool lifecycle, SSL configuration, and connection failure handling are implemented and tested.

## Safe next step

The read-only schema audit and row profile have already been run on the existing Supabase project. Before any DDL, re-confirm the selected project/environment and map the five current public tables, their RLS policies, the `adjust_stock` function, and the existing test product. Do not run the isolated baseline against the existing project, do not delete or rename public tables, and do not share database credentials or service-role keys.

## Release gate

No live database switch or deployment until:
- the actual Supabase schema audit has been reviewed;
- every required table, column, constraint, index, function, and RLS policy has a documented mapping;
- authentication and authorization have been tested with least-privilege access;
- transaction and concurrency tests cover orders, stock, purchases, POS, returns, and customer price approval;
- an export/import rehearsal and verified rollback/backup procedure have succeeded.
