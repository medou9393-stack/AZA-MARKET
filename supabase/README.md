# Supabase database preparation

## Current state

The running AZA MARKET application still uses SQLite. The existing Supabase project is separate and is not connected to the application.

The application schema baseline is in `migrations/202612090001_aza_app_baseline.sql`. The additive cashier-shift migration is `migrations/202612090002_cash_register.sql`. The granular staff permissions migration is `migrations/202612090003_staff_permissions.sql`. All migrations create or alter objects only in the isolated `aza_app` schema and do not modify the existing `public` tables. Apply the baseline, cash-register, and staff-permissions migrations in order, only in a disposable test database until cutover is approved.

## Audit the existing project first

1. Open the AZA MARKET project in Supabase.
2. Open **SQL Editor** and create a new query.
3. Open `schema-audit.sql` from this repository and copy its contents into the SQL Editor.
4. Run the query. It is read-only and returns one JSON result describing the current `public` schema.
5. Keep the result available for the schema comparison step. Do not share database passwords, API keys, access tokens, or the Supabase service-role key.

## Important safety rules

- Do not run the baseline migration in production yet.
- The latest read-only audit returned five existing `public` tables (`categories`, `customers`, `products`, `orders`, and `order_items`). Do not delete or rename them. Re-run the read-only audit before any future migration because the live schema may change.
- Do not expose a service-role key in browser code, screenshots, chat, or GitHub.
- Do not switch the application to PostgreSQL until schema parity, authentication/RLS behavior, transaction semantics, and integration tests have been verified.
- Use a separate test project or disposable database for migration trials.

The audit result will be compared with the SQLite schema in `database.js` before any live migration is planned.
