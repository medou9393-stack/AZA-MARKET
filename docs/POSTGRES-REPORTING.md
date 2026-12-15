# PostgreSQL financial reporting repository

The reporting repository in `reports.repository.js` targets the isolated
`aza_app` PostgreSQL schema. It is intentionally separate from the current
SQLite-backed Express routes and is not enabled in production.

## API

Create it with an injected database adapter:

```js
const { createReportsRepository } = require('./reports.repository');
const reports = createReportsRepository(postgresDatabase);
```

- `summary({ from, to })`: net revenue, returns, cost of goods sold, gross
  profit, expenses, net profit, sales count, expense count, and average sale.
- `daily({ from, to })`: daily revenue and gross profit after returns.
- `topProducts({ from, to, limit })`: ranked products by net revenue.
- `byCategory({ from, to })`: net quantity, revenue, cost, and profit by category.

Dates use inclusive ISO `YYYY-MM-DD` bounds. All values are parameterized;
limits are capped. Sale returns are subtracted once from sales, including fully
returned sales, to avoid double-counting a refund.

## Safety and integration status

- Requires an injected PostgreSQL adapter; it does not open a connection itself.
- Uses only the isolated `aza_app` schema.
- Unit tests use a fake database adapter and are included in `npm test`.
- This repository is not yet wired to Express, authentication, or the live
  Supabase project. Do not apply the isolated baseline migration to the live
  `public` schema as a shortcut.
