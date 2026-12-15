# PostgreSQL cutover readiness

## Current state

- The PostgreSQL schema, adapter, repositories, auth service, async session middleware, isolated authentication routes, and granular staff permission guards, administrator employee-session review/revocation, and employee password reset with forced session revocation are implemented on the work branch. Staff permissions cover POS, cash, orders, QR scanning, inventory read/adjust, catalog, suppliers, purchases, customers, expenses, and reports; administrators bypass scoped checks.
- The async auth routes are tested independently but are intentionally not mounted in `server.js`.
- The live Express application remains SQLite-backed. Do not set a database-mode flag or point the production app at PostgreSQL until the request lifecycle and all route dependencies have been migrated and tested.
- No Supabase/public-schema migration or live database write is part of this work.

## Why auth-only mounting is unsafe

The current `server.js` still contains roughly 79 direct `db.prepare(...)` call sites. They cover:

1. Request bootstrap: sessions, user hydration, unread notification counts, and active categories.
2. Storefront: featured products, catalog search, product detail, recommendations, and public order tracking.
3. Account: order history/details, payments, notifications, profile, password, and order cancellation/final-price responses.
4. Admin catalog and inventory: product/category management, stock adjustments, movement history, and low-stock views.
5. Orders: order queues, preparation/review, picking, ready/delivery/delivery confirmation, and related order events/items.
6. POS: sales, sale details, line items, and returns.
7. Suppliers and purchasing: supplier records, supplier payments, purchase lists and receiving.
8. Customer accounts and balances: customer list, payment ledger, charges, and account balances.
9. Expenses and reporting: expense CRUD and summary/report queries.
10. Health/readiness: SQLite-specific probes and table checks.

Changing only the session store would make PostgreSQL user IDs flow into SQLite account and commerce queries. This could show incorrect accounts or mutate the wrong records. It would also leave request locals and CSRF/session behavior split across two databases.

## Required cutover sequence

1. Build an async request-context loader for categories, notifications, and user/session data using PostgreSQL repositories.
2. Migrate storefront read routes and templates to the PostgreSQL catalog repository; add browser tests for search, detail, and category navigation.
3. Migrate customer account/order/payment/notification routes and verify ownership checks end to end.
4. Migrate admin catalog and stock operations; preserve audit records and transactional stock invariants.
5. Migrate order lifecycle, picking/final-price approval, POS, returns, supplier/purchase, customer ledger, expenses, and reports.
6. Replace SQLite-specific health/readiness and backup assumptions with database-aware implementations.
7. Add an explicit opt-in runtime mode only after all route groups pass isolated PostgreSQL integration and browser tests.
8. Perform a separately approved, read-only reconciliation of the target database, then a separately approved migration and deployment plan. Never auto-delete existing public-schema data.

## Authentication modules

- `postgres-auth-middleware.js`: async cookie/session resolution and guest-session creation.
- `postgres-auth-routes.js`: login, registration, logout, profile, and password routes.
- Both are dependency-injected and tested without mounting into the current SQLite application.
- The route stack must be mounted after the PostgreSQL session middleware and CSRF guard, and only after the rest of the application has a consistent PostgreSQL request/data boundary.

## Storefront catalog phase (implemented, isolated)

- Expanded `catalog.repository.js` with parameterized product listing, category filtering, allowlisted sorting, featured products, active product details, related products, and POS search.
- Added `postgres-storefront-routes.js` for the public home, catalog, product detail, and product-search API routes.
- Added unit tests for filter binding, sort allowlisting, result limits, route rendering, missing products, and search API behavior.
- These routes are intentionally not mounted in the current server yet. The current global request bootstrap and account/order/cart/checkout paths still rely on SQLite; mounting only the public catalog would create a mixed data source where product IDs and stock values could disagree with the cart and order database.
- Next: migrate cart/checkout/order creation and customer-facing order tracking to the same PostgreSQL catalog and order repositories, then add end-to-end browser coverage before considering a unified PostgreSQL mode.

## Checkout and public tracking phase (implemented, isolated)

- `orders.repository.js` now includes a phone-and-order-number lookup for public tracking. It normalizes spaces and hyphens, requires both exact identifiers, and only then loads that order's line items and event history.
- `postgres-order-public-routes.js` provides authenticated order creation and public order tracking. Customer identity (user ID, name, phone) is taken from the authenticated request, never trusted from browser fields. Prices and stock remain database-derived inside the transactional order repository.
- Tests cover checkout identity binding, unauthenticated rejection, successful tracking, and wrong-phone non-disclosure.
- The routes are not mounted yet: the current browser checkout redirects to `/account/orders/:id`, and the account detail/history pages, notifications, cart and full session/request bootstrap still need their PostgreSQL implementation. Mounting this API alone would leave the user facing SQLite-backed account pages after creating a PostgreSQL order.
- Next: implement ownership-scoped customer order history/detail and the matching account UI data services, then migrate cancellation and final-weight approval to the PostgreSQL order repository.

## Customer account phase (implemented, isolated)

- `orders.repository.js` now lists customer orders and loads a single order only when both order ID and authenticated user ID match. Item and event queries run only after that ownership check.
- `postgres-account-routes.js` provides the account dashboard, owned order detail, and mark-all-notifications-read routes using the PostgreSQL order, notification, and customer-payment repositories.
- The account page data is assembled asynchronously and reads the balance from the PostgreSQL customer ledger.
- Tests cover account aggregation, order-detail ownership, denial of another customer's order, and notification read ownership. Customer cancellation is also ownership-checked in the same row-locked transaction, and confirmed orders release their reservations before cancellation.
- The account router remains isolated until PostgreSQL session/request locals, cart, profile/password, payment UI, cancellation, final-price approval, and all other server route groups can run consistently on PostgreSQL.

## Picking and final-weight approval phase (implemented, isolated)

- `orders.repository.js` now updates actual picked quantities inside a transaction, locks order/item/product rows, adjusts reserved stock, records stock movements, recalculates subtotal and delivery fees, and notifies the customer when the final amount differs from the quote.
- Customer approval is ownership-scoped. Approval records its timestamp; rejection cancels the order and releases the remaining reservation atomically. Picking cannot be edited after approval, actual quantities cannot exceed ordered quantities, and the order lifecycle cannot advance while approval is pending or rejected.
- `postgres-account-routes.js` exposes the customer's approve/reject action; `postgres-order-admin-routes.js` exposes staff picking, confirmation, and lifecycle actions behind injected staff authorization.
- Unit tests cover reservation adjustments, missing-quantity reasons, amount recalculation, approval gating, cross-customer denial, rejection release, and staff-only routes.
- These routes remain isolated and unmounted until the full server request bootstrap, admin list/detail screens, QR flow, and remaining operations are migrated to the same PostgreSQL database.

## Administrative operations API phase (implemented, isolated)

- Added `postgres-operations-routes.js` as a dependency-injected API for PostgreSQL catalog/category management, inventory reservations/releases/fulfillment, POS sales and returns, suppliers and supplier payments, purchases and receiving, customer charges/payments, expenses, and financial reports.
- Catalog, stock, supplier, purchase, customer-ledger, expense, and reporting endpoints require the injected admin authorization middleware. POS endpoints require staff authorization. Customer sessions are denied from both groups.
- The authenticated actor ID is supplied server-side to audited writes; browser-supplied actor IDs are overwritten. Catalog management remains separate from stock mutation, and stock-changing work stays inside transactional repositories.
- Purchase draft receiving now accepts and records the authenticated staff actor in its audit event.
- Route tests verify authorization boundaries, actor binding, and representative catalog, inventory, POS, purchasing, expense, and reporting flows.
- This API is not mounted in the running SQLite app. Before PostgreSQL cutover, remaining tasks include the unified async request-context bootstrap, matching admin/storefront templates and browser flows, CSRF/session integration, health/readiness and backup handling, full PostgreSQL integration coverage for each operation, and an approved data reconciliation/migration.

## Async request-context phase (implemented, isolated)

- Added `notifications.countUnread(userId)` so the navigation badge uses an exact PostgreSQL count rather than a capped notification list.
- Added `postgres-request-context.js` to load active categories and the signed-in user's unread notification count asynchronously, then populate the shared EJS locals (`user`, CSRF token, categories, unread count, current path, query, app name, and injected common helpers).
- The middleware requires the PostgreSQL session middleware to have run first, avoids querying notification counts for guests, preserves pre-existing response locals, and forwards database errors.
- Unit tests cover authenticated and guest requests, local values, middleware ordering, and database error propagation.
- The module is not mounted in `server.js`; doing so before all remaining handlers and templates are switched would still mix PostgreSQL sessions with SQLite-backed routes.

## PostgreSQL runtime composition (implemented, not activated)

- Added `postgres-runtime.js` to wire the PostgreSQL pool adapter, all repositories, auth service, session middleware, request-context middleware, CSRF guard, and storefront/account/order/admin/operations routers into one isolated Express router.
- The composition enforces middleware order: PostgreSQL session, async request context, CSRF, then application routes. It provides explicit authentication, staff, and admin guards.
- A caller must provide a configured pool, Express, and CSRF middleware. The factory does not open connections during import, apply migrations, mutate Supabase, or mount itself into the live app.
- Tests verify all repositories and routers are composed, middleware order is correct, and role guards reject unauthorized users.
- The runtime remains unmounted. The live app still has SQLite-specific route handlers, templates, readiness checks, and backup logic; activating this router without replacing those paths would create split-brain behavior.

## PostgreSQL health and readiness phase (implemented, isolated)

- Added `/health/live` as a database-independent process liveness probe and `/health/ready` as a PostgreSQL readiness probe.
- Readiness verifies database connectivity and the complete expected `aza_app` table set. It returns HTTP 503 when the database is unavailable or the schema is incomplete, without exposing connection details.
- Health routes are mounted before session creation and request-context loading so the liveness endpoint remains usable during database outages.
- Unit tests cover complete and incomplete schemas, connection failures, and safe error responses.

## PostgreSQL admin read models phase (implemented, isolated)

- Added staff-authorized read APIs for filtered order lists and full order details (items and event history), customer lookup, and stock movement history.
- Added parameterized repository queries with bounded result limits, validated order-status filters, and product ID validation. Customer lists expose only customer account fields and never password/session data.
- Wired the new queries into the composed PostgreSQL runtime and added route authorization plus repository query tests.
- These are API endpoints only; the legacy EJS admin pages still submit to SQLite handlers and are not switched over. They must be migrated together with their form actions before the PostgreSQL router can be mounted in the live app.

## PostgreSQL customer profile phase (implemented, isolated)

- The PostgreSQL auth router already handles both customer profile updates and password changes. Profile writes derive the user ID from the authenticated session and use the audited users repository.
- Password changes validate the new password, verify the current password, revoke existing sessions, clear the current session cookie, and redirect the customer to a fresh login. Auth-route tests cover both flows.
- The account router remains focused on order ownership, final-price approval, cancellation, and notifications; duplicate profile handling was removed.

## PostgreSQL catalog read phase (implemented, isolated)

- Added an administrative category query that can include inactive categories, plus a product detail query for edit workflows.
- Exposed staff/admin-gated API routes for category lists and individual product details; existing product/category mutations remain audited and inventory remains separate from catalog editing.
- Tests cover active/inactive category filtering and the new API route dispatch.

## Runtime bootstrap audit (2026-12-09)

A follow-up review of the live entry point, package manifest, Docker image, environment example, and CI workflow confirms additional blockers that must be resolved before any PostgreSQL runtime switch:

- `server.js` imports `./database` at process startup. `database.js` immediately creates the SQLite data directories, opens the SQLite file, applies SQLite schema upgrades, and exports synchronous database operations. This happens before any route can be delegated to the isolated PostgreSQL router.
- `server.js` still owns the global SQLite session creation/resolution, CSRF handling, request locals, SQLite health probes, scheduled SQLite backup, and the complete legacy route set. Mounting the PostgreSQL router alongside these handlers would not replace those dependencies and would create competing route/session/data boundaries.
- `package.json` does not declare the `pg` driver. The PostgreSQL CI job installs `pg` into a temporary directory solely for the isolated integration test via `NODE_PATH`; that does not make the driver available to a deployed application.
- `postgres-runtime.js` accepts an injected pool and deliberately does not create or own it. There is not yet a production pool/bootstrap module, validated PostgreSQL environment configuration, connection timeout/retry policy, or graceful pool shutdown lifecycle.
- `.env.example` currently documents SQLite and optional object-storage settings, but no PostgreSQL connection configuration. The Docker image still starts `server.js` and its health check targets the SQLite-backed `/health` route.

### PostgreSQL pool bootstrap (implemented, not activated)

- Added `postgres-pool.js` as an injected `pg.Pool` factory. Importing it or constructing the pool does not open a network connection; callers explicitly invoke `verify()` when startup policy permits.
- Validates PostgreSQL URL protocol/database name or the discrete host/database/user settings before creating a pool. Pool size and connection/idle timeouts are bounded and validated; TLS verification is enabled when `PGSSLMODE=require|verify-ca|verify-full`.
- Exposes an idempotent `close()` for graceful shutdown and a connectivity probe that returns no connection details. The module does not log credentials, run migrations, or select a runtime mode.
- Added `postgres-pool.test.js` for invalid configuration, pool bounds, TLS configuration, lazy connection, verification, and idempotent shutdown. The test is part of `npm test`.
- The production dependency on `pg`, environment documentation, deployment health check, and server lifecycle wiring remain deliberately unmodified. This module is not connected to `server.js` and does not activate PostgreSQL.

### Real Express + PostgreSQL runtime integration (implemented, CI-gated)

- Added `postgres-runtime.integration.test.js`, which mounts the complete composed PostgreSQL router into a real Express application and uses the disposable PostgreSQL service from CI.
- The integration test exercises database-independent liveness, database/schema readiness, guest-session creation and persistence, HttpOnly/SameSite cookie attributes, public storefront settings, CSRF rejection for a state-changing request, and logout revocation of the guest session.
- CI runs this test after applying the isolated migrations and installing the PostgreSQL driver into its temporary test-only directory.
- This is an integration harness, not a production bootstrap: it does not mount PostgreSQL into `server.js`, alter the live SQLite path, connect to the owner's Supabase project, or apply migrations outside the disposable CI database.
- Customer registration and login are exercised end to end through the real Express router and disposable PostgreSQL database. CI verifies guest-to-customer registration, password hashing, secure cookie flags, session rotation/revocation, invalid-password rejection, and case-insensitive email login.
- Registration without a valid CSRF token is rejected. A second registration using an existing email returns HTTP 409 and leaves exactly one user row. An inactive customer cannot log in even with the correct password, receives no session cookie, and any previously issued session no longer resolves. These duplicate-email, registration-CSRF, and inactive-account checks pass in CI.
- Multipart upload CSRF, static asset parity, graceful process shutdown, and complete route/template parity remain separate gates.

### Safe next implementation sequence

1. Keep the live app on SQLite. Do not add a runtime flag or mount the isolated router as a partial workaround.
2. Design and test a standalone PostgreSQL bootstrap module that validates configuration, lazily creates a bounded pool, verifies connectivity, and closes the pool on graceful shutdown. Keep secrets out of logs and never provide a service-role key to browser code.
3. Decide and review the runtime dependency strategy for `pg` (application dependency and lockfile update) before changing the Docker image or deployment configuration.
4. Build a dedicated integration harness that starts the complete PostgreSQL runtime with real Express middleware and a disposable PostgreSQL database, then tests session cookies, guest sessions, CSRF (including multipart upload handling), login/logout, static assets, error handling, readiness, and shutdown.
5. Only after route/template parity and those tests are complete should the entry point be refactored to select one coherent database runtime. SQLite initialization must not run in PostgreSQL mode, and PostgreSQL sessions must never coexist with SQLite commerce routes.
6. Keep production deployment, Supabase DDL/DML, data migration, and `main` merge as separate approval gates.

These are newly documented release blockers, not a claim that the PostgreSQL runtime is production-ready. The PostgreSQL schema CI job remains a disposable test only; it does not connect to the owner's Supabase project.
