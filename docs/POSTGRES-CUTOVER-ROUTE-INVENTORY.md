# AZA MARKET PostgreSQL cutover route inventory

This is the execution checklist for replacing the SQLite-backed Express application with the isolated PostgreSQL runtime. It is intentionally kept on `fix-project-paths`; it does not enable PostgreSQL in production.

## Baseline audit

A source audit of `server.js` on 2026-12-09 found:

- 85 direct `db.prepare(...)` call sites.
- 3 synchronous SQLite transaction call sites.
- 48 application route declarations, excluding middleware/static asset routes.
- The PostgreSQL runtime already composes async session, request context, CSRF, auth, storefront, public orders, account, order admin, admin UI, and operations routers.
- Runtime composition is tested, but is not mounted in `server.js`.

## Cutover gates

- [ ] Migrate request bootstrap and session creation/resolution; verify cookies, expiry, guest carts, CSRF, locals and logout.
- [ ] Migrate authentication and registration; verify email uniqueness, password hashing, session rotation and password-change revocation.
- [ ] Migrate storefront home, catalog, product detail, related products, search and category navigation; verify product IDs and active flags.
- [ ] Migrate cart persistence, checkout, price calculation, stock reservation, order creation and public tracking as one consistent data flow.
- [ ] Migrate customer account, order history/detail, notifications, profile, password, cancellation and final-weight approval.
- [ ] Migrate admin dashboard and catalog editing, image uploads, product archive and inventory adjustments.
- [ ] Migrate order queue, order detail, lifecycle actions, picking, QR scanner and scan confirmation.
- [ ] Migrate inventory views and stock movement screens.
- [ ] Migrate POS, receipts, sales history and returns.
- [ ] Migrate supplier management, supplier payments, purchase drafts, purchase receipt and purchase history.
- [ ] Migrate customer directory, customer charges and customer payments.
- [ ] Migrate expenses and all report/export calculations.
- [ ] Replace SQLite backup/restore and health/readiness behavior with PostgreSQL-safe operations.
- [ ] Add browser tests for the complete customer and staff journeys against the PostgreSQL runtime.
- [ ] Prove that no live route reads or writes SQLite commerce tables when PostgreSQL mode is selected.
- [ ] Only then add an explicit opt-in runtime switch with a safe rollback path.
- [ ] Separately review and approve read-only Supabase reconciliation, migration, and deployment.

## Route ownership map

| Existing SQLite route area | PostgreSQL target | Cutover condition |
|---|---|---|
| `/health`, `/health/ready` | `postgres-health.js` | Runtime health probes replace SQLite probes |
| Global session/request bootstrap | `postgres-auth-middleware.js`, `postgres-request-context.js` | No SQLite session or notification/category reads |
| `/`, `/products`, `/products/:id`, `/api/products` | `postgres-storefront-routes.js` | Templates and cart use the same PostgreSQL product IDs |
| `/track`, `/api/orders` | `postgres-order-public-routes.js` | Tracking, checkout and order persistence are one database |
| `/login`, `/register`, `/logout` | `postgres-auth-routes.js` | Session rotation and CSRF tested end to end |
| `/account/*` | `postgres-account-routes.js`, auth router | Ownership, profile, password, payment and notification flows migrated |
| `/admin/orders/*`, `/admin/picking/*` | `postgres-order-admin-routes.js`, `postgres-admin-ui.js` | Lifecycle, picking, QR and final-price approval browser flows tested |
| `/admin/products/*`, `/admin/inventory` | catalog/inventory repositories, operations router, admin UI | Uploads, archive, stock adjustments and audit history migrated |
| `/admin/pos`, `/admin/sales/*` | sales repository, operations router, admin UI | POS, receipt and return flows tested |
| `/admin/suppliers/*`, `/admin/purchases` | suppliers/purchases repositories, operations router, admin UI | Supplier ledger and receipt lifecycle tested |
| `/admin/customers/*` | users/customer-payments repositories, operations router, admin UI | Customer balances and payment ledger migrated |
| `/admin/expenses`, `/admin/reports/*` | expenses/reports repositories, operations router, admin UI | Totals reconciled against source transactions |
| `/admin/backups/*` | PostgreSQL backup/restore tooling | Restore drill documented and tested; no SQLite file assumptions |

## Known non-database concerns

- Image storage is currently handled by `storage.js`; keep object/file storage independent from the database migration and verify product image references survive the cutover.
- QR generation uses `qr.js`; retain token compatibility and verify staff scan confirmation against PostgreSQL order state.
- The legacy templates and forms still submit to the SQLite handlers. A PostgreSQL API existing behind a router does not by itself migrate those browser flows.
- The current Supabase public schema is separate from the isolated `aza_app` schema. Do not rename, drop, overwrite, or copy public tables without a separately approved migration.

## Release rule

Do not mount `createPostgresRuntime()` into the live app, do not set a database-mode flag, do not run DDL against the real Supabase project, and do not deploy until every applicable gate above is checked and both automated and browser tests pass on the exact candidate commit.
