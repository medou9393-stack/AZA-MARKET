# PostgreSQL adapter design and migration blockers

## Verified current architecture

The application is not using a generic SQL client. It uses `better-sqlite3` directly and synchronously throughout the request lifecycle.

Evidence from the current source:
- `database.js` constructs `new Database(DB_PATH)`, configures SQLite PRAGMAs, and exports `db.prepare(...)` plus a synchronous transaction wrapper.
- `server.js`, `commerce.js`, and `reports.js` call `.prepare(sql).get()`, `.all()`, and `.run()` directly.
- Insert IDs are read from SQLite's `lastInsertRowid`.
- SQL uses SQLite-specific `datetime('now')`, `date(...)`, `MAX(0, ...)`, and SQLite date modifiers.
- `commerce.js` relies on synchronous transactions and immediate write locking to protect inventory reservations and POS stock.

The current dependencies include `better-sqlite3`; there is no PostgreSQL driver or Supabase client yet.

## Why a drop-in replacement is unsafe

PostgreSQL network/database calls are asynchronous. A fake synchronous `db.prepare()` compatibility layer would either block the Node.js event loop or hide asynchronous failures and transaction boundaries. It would not safely preserve current inventory concurrency guarantees.

Do not simply replace `better-sqlite3` with `pg`, add a connection string, or point the existing routes at Supabase.

## Required target design

1. Introduce a repository/data-access layer with explicit async methods for each domain: users/sessions, catalog, orders, inventory, POS/sales, suppliers/purchases, customers/payments, expenses, and reports.
2. Refactor callers to `await` repository methods, including Express handlers, seed scripts, backups, and tests.
3. Use PostgreSQL parameter placeholders (`$1`, `$2`) and `INSERT ... RETURNING id`; do not emulate `lastInsertRowid`.
4. Implement transaction helpers using one checked-out PostgreSQL client per transaction: `BEGIN`, all statements on that client, then `COMMIT` or `ROLLBACK`, always releasing the client.
5. Preserve inventory correctness with row-level locks (`SELECT ... FOR UPDATE`) or atomic conditional updates. Add concurrency tests for two orders competing for the same available stock and for duplicate product lines in a POS sale.
6. Replace SQLite date functions with explicit, timezone-aware PostgreSQL expressions. The business timezone is Africa/Casablanca; define date-boundary behavior and test daylight/timezone cases.
7. Map SQLite integer booleans and numeric values deliberately. Use NUMERIC for currency and defined precision for fractional quantities; do not use floating-point arithmetic for money.
8. Define a deliberate authorization model. A server-side database credential can bypass Supabase RLS depending on its role. Never put a service-role key or database password in browser code. Either use a carefully scoped server database role with application authorization, or use Supabase Auth/JWT context with policies and tests.
9. Keep SQLite as the active production path until PostgreSQL parity tests and a reversible data migration have passed in a separate test environment.

## Migration sequence

- **A. Schema audit:** compare the read-only output from `schema-audit.sql` with `database.js` and the isolated `aza_app` baseline.
- **B. Adapter foundation:** add PostgreSQL connection configuration and transaction tests without changing the active SQLite path.
- **C. Domain-by-domain refactor:** move one domain at a time behind async repository methods, retaining SQLite tests.
- **D. Parity and migration:** test every workflow on both backends, validate counts/checksums/foreign keys, and rehearse rollback.
- **E. Cutover:** only after explicit approval, backup, and a verified rollback plan.

## Current status

No PostgreSQL driver has been added. No application code has been switched to PostgreSQL. No Supabase secrets are stored in the repository. Existing SQLite behavior remains the active implementation.


## Users and sessions repository foundation

A first isolated PostgreSQL users/sessions repository now exists in `users.repository.js`. It provides parameterized async operations for user creation and lookup, profile/password-hash updates, hashed-token session creation and lookup, session deletion, and expiry cleanup. Password hashing remains in the existing application auth module; the repository accepts only an already-derived password hash and never receives or stores a raw password. Session tokens are accepted only as SHA-256 hashes, not raw browser tokens.

The isolated baseline adds a unique index on `lower(email)` so email uniqueness is case-insensitive, matching the current SQLite behavior. Repository tests cover validation, parameterization, session handling, and user lookups.

This is a repository foundation only. It is deliberately not wired into Express, and no live Supabase schema or data was changed. The SQLite auth/session path remains active until all domain repositories, async route refactoring, auth/authorization tests, and migration rehearsals are complete.

## POS sales, returns, and customer account payments

Isolated async repositories now exist in `sales.repository.js` and `customer-payments.repository.js`.

- POS sales lock active product rows in ascending ID order, combine duplicate product lines, price from database snapshots, check available stock excluding reservations, and atomically write the sale, sale items, stock changes, stock movements, and audit event.
- Sale returns lock the sale and matching sale item, reject returns beyond the remaining sold quantity, optionally restock inventory, write a return stock movement, update the sale return state, and audit the operation in the same transaction.
- Customer account charges and payments lock the customer row before changing the balance. Payments are recorded in the customer payment ledger; both actions write audit events atomically.
- Unit-style repository tests cover duplicate lines, stock checks, returns, balances, and audit entries. `postgres-repositories.integration.test.js` also runs these workflows against a real ephemeral PostgreSQL service in GitHub Actions, including stock before/after, return state, and customer balance/payment ledger.

These repositories remain isolated from the live Express/SQLite routes. The PostgreSQL driver is installed temporarily in the CI job for integration testing and is not an application dependency. No production database or Supabase credentials are used.

## Administrative catalog repository

An isolated PostgreSQL catalog administration repository now exists in `catalog-admin.repository.js`. It supports category creation, updates and activation; product creation, updates, activation, filtered listing and lookup. Writes run in transactions and add audit events in the same transaction. Product creation deliberately starts with zero stock: stock must be changed through the inventory repository so quantities cannot bypass stock movements or reservation safeguards. Optional product fields use schema defaults, and absent barcodes are stored as NULL to avoid collisions with the unique barcode constraint.

The repository is covered by `catalog-admin-repository.test.js` and included in the CI test scripts. It is not wired into Express or the active SQLite application. The isolated PostgreSQL schema remains a test/design target only; no Supabase public tables or production data were changed.

## Isolated authentication service

An application-level authentication service now exists in `auth-service.js`. It composes the existing scrypt password functions with the async PostgreSQL users/sessions repository and provides guest-session creation, customer registration (always forcing the `customer` role), login, session resolution, logout, profile updates, and password changes that revoke all existing user sessions. Duplicate-email conflicts are returned as a safe registration result. It returns only safe user fields, stores only SHA-256 session-token hashes, validates password changes, and uses a dummy scrypt hash for the unknown-email login path.

The service is dependency-injected and covered by `auth-service.test.js`; the test is included in both npm test scripts. The PostgreSQL integration job also exercises registration, login, session resolution, password change/session revocation, re-login, and logout against the real CI PostgreSQL service. This is still an isolated service: Express middleware, cookies, CSRF handling, login/register routes, and the SQLite production path have not been switched. Registration remains on the existing SQLite path until a complete transactional registration/session workflow and route-level parity tests are designed. No PostgreSQL driver or Supabase connection has been added, and no live database was changed.

Registration and password changes use dedicated repository transactions: `createUserWithSession` inserts the customer, initial hashed-token session, and audit event atomically; `updatePasswordHashAndRevokeSessions` updates the password, revokes every existing session, and records the audit event atomically. The auth service requires these operations rather than performing multiple independent writes, avoiding orphaned accounts or partially applied password changes.

## Express session middleware boundary

`postgres-auth-middleware.js` provides an isolated asynchronous Express-compatible middleware factory. It resolves the `aza_session` cookie through the PostgreSQL auth service, creates a guest session when absent or expired, preserves the existing `req.session` / `req.user` / `res.locals.csrfToken` contract, and forwards database errors to Express. It is deliberately not mounted by `server.js` yet: the current server still has synchronous SQLite-backed route handlers and shared request locals (categories, notifications, and other data). Mounting this middleware alone would create a mixed-session system and break login/logout flows. The next integration step must move the complete authentication route lifecycle and request bootstrap behind one explicit database-mode boundary, with end-to-end tests, before any production switch.

## PostgreSQL authentication route boundary

`postgres-auth-routes.js` now provides isolated async handlers for login, customer registration, logout, profile updates, and password changes. It preserves the existing form/view names and redirects, normalizes email and Moroccan phone input, rejects unsafe post-login redirect targets, enforces the auth service's 12-character password minimum, rotates the guest session after login/registration, and clears the cookie after logout/password change. All POST handlers are intended to run after the PostgreSQL session middleware and the existing CSRF guard.

These routes are not mounted in `server.js` yet. The current server bootstraps SQLite-backed categories, notifications, commerce routes, and many synchronous data reads on every request. Switching only auth routes would create two competing identity stores and could let SQLite-backed account/commerce handlers misinterpret PostgreSQL user IDs. A safe cutover needs a complete request bootstrap and account/commerce data boundary, plus end-to-end tests against the chosen database, before enabling a runtime mode flag.
