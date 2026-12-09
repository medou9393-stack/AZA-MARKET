# AZA MARKET database parity review

Reviewed on 2026-12-09 against:
- `database.js` (current SQLite schema)
- `supabase/migrations/202612090001_aza_app_baseline.sql` (isolated PostgreSQL baseline)
- `supabase/schema-audit.sql` (read-only audit of the existing Supabase `public` schema)

## Current architecture

The Express application still imports the synchronous SQLite database from `database.js`. The PostgreSQL adapter and repositories are separate modules and are not connected to the server routes. The baseline creates `aza_app`; it does not migrate or replace the existing Supabase `public` tables.

## Table coverage

The SQLite schema and isolated `aza_app` baseline cover the same 20 application tables:

`users`, `sessions`, `categories`, `products`, `orders`, `order_items`, `order_events`, `notifications`, `stock_movements`, `suppliers`, `purchases`, `purchase_items`, `supplier_payments`, `sales`, `sale_items`, `sale_returns`, `customer_payments`, and `expenses`.

The existing Supabase `public` project was previously set up with nine tables (`profiles`, `categories`, `suppliers`, `products`, `orders`, `order_items`, `stock_movements`, `expenses`, `audit_log`). That is a separate schema and is not yet proven equivalent to either application schema. The read-only audit output is still required before planning any migration against it.

## Confirmed differences and migration risks

1. **Synchronous versus asynchronous access:** current routes and services call synchronous better-sqlite3 APIs. PostgreSQL repositories return promises. Switching the connection alone is unsafe; route/service call chains need an explicit async migration.
2. **Numeric precision:** SQLite uses floating-point `REAL`; PostgreSQL uses fixed-precision `NUMERIC`. All values returned by PostgreSQL that participate in arithmetic must be normalized deliberately. Monetary values should remain decimal-safe; stock quantities need their 3-decimal scale preserved.
3. **Boolean representation:** SQLite stores flags as integer values (0/1); PostgreSQL returns booleans. Templates and business logic must not assume the old representation.
4. **Date representation:** SQLite currently stores many timestamps as text produced by `datetime('now')`; PostgreSQL uses `TIMESTAMPTZ` and `DATE`. Formatting, comparisons, JSON serialization, and date-only filters need explicit normalization and timezone tests.
5. **Email uniqueness:** SQLite declares `email TEXT UNIQUE COLLATE NOCASE`; PostgreSQL's ordinary `UNIQUE(email)` is case-sensitive. Before moving authentication, normalize email consistently and enforce case-insensitive uniqueness in PostgreSQL (for example, a unique index on `lower(email)`).
6. **Audit log:** the existing Supabase `public` setup includes `audit_log`, while the current SQLite application schema and isolated baseline do not. Determine whether this is an intentional Supabase-only security log or an application feature before mapping it.
7. **IDs and driver behavior:** SQLite IDs are integers and better-sqlite3 returns numeric insert IDs; PostgreSQL uses BIGINT identity columns. The `pg` driver may return BIGINT values as strings. Normalize IDs safely and never silently round values outside JavaScript's safe-integer range.
8. **Runtime dependency:** `package.json` currently does not include the PostgreSQL `pg` driver, and there is no production pool factory. Do not enable PostgreSQL mode until the dependency, pool lifecycle, SSL configuration, and connection failure handling are implemented and tested.

## Safe next step

Run `schema-audit.sql` in the existing Supabase SQL Editor and compare its JSON output with this application schema. The query is read-only. Do not run the isolated baseline against the existing project, do not delete or rename the current `public` tables, and do not share database credentials or service-role keys.

## Release gate

No live database switch or deployment until:
- the actual Supabase schema audit has been reviewed;
- every required table, column, constraint, index, function, and RLS policy has a documented mapping;
- authentication and authorization have been tested with least-privilege access;
- transaction and concurrency tests cover orders, stock, purchases, POS, returns, and customer price approval;
- an export/import rehearsal and verified rollback/backup procedure have succeeded.
