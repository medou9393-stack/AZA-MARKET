'use strict';

/** Financial reporting queries for the isolated aza_app PostgreSQL schema. */
function createReportsRepository(database) {
  if (!database || typeof database.one !== 'function' || typeof database.many !== 'function') {
    throw new TypeError('A PostgreSQL database adapter is required');
  }

  function fail(message) { return Object.assign(new Error(message), { status: 400 }); }
  function dateValue(value, fallback = null) {
    if (value == null || value === '') return fallback;
    const s = String(value);
    const parsed = new Date(s + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== s) {
      throw fail('Invalid report date');
    }
    return s;
  }
  function range(options = {}) {
    const from = dateValue(options.from);
    const to = dateValue(options.to);
    if (from && to && from > to) throw fail('Report start date must not be after end date');
    return [from, to];
  }

  async function summary(options = {}) {
    const [from, to] = range(options);
    const sales = await database.one(
      `SELECT COALESCE(SUM(total),0) AS revenue,
        COALESCE(SUM(cost_total),0) AS cogs, COUNT(*)::int AS sales_count
       FROM aza_app.sales
       WHERE status <> 'returned'
         AND ($1::date IS NULL OR created_at >= $1::date)
         AND ($2::date IS NULL OR created_at < ($2::date + INTERVAL '1 day'))`,
      [from, to]
    );
    const returns = await database.one(
      `SELECT COALESCE(SUM(r.amount),0) AS returns,
        COALESCE(SUM(r.cost_amount),0) AS returned_cost
       FROM aza_app.sale_returns r JOIN aza_app.sales s ON s.id=r.sale_id
       WHERE ($1::date IS NULL OR s.created_at >= $1::date)
         AND ($2::date IS NULL OR s.created_at < ($2::date + INTERVAL '1 day'))`,
      [from, to]
    );
    const expenses = await database.one(
      `SELECT COALESCE(SUM(amount),0) AS expenses, COUNT(*)::int AS expense_count
       FROM aza_app.expenses
       WHERE ($1::date IS NULL OR expense_date >= $1::date)
         AND ($2::date IS NULL OR expense_date <= $2::date)`,
      [from, to]
    );
    const revenue = Number(sales.revenue) - Number(returns.returns);
    const cogs = Number(sales.cogs) - Number(returns.returned_cost);
    const grossProfit = revenue - cogs;
    return {
      revenue, returns: Number(returns.returns), cogs, gross_profit: grossProfit,
      expenses: Number(expenses.expenses), net_profit: grossProfit - Number(expenses.expenses),
      sales_count: Number(sales.sales_count), expense_count: Number(expenses.expense_count),
      average_sale: Number(sales.sales_count) ? revenue / Number(sales.sales_count) : 0,
      from, to
    };
  }

  async function daily(options = {}) {
    const [from, to] = range(options);
    return database.many(
      `WITH movements AS (
         SELECT s.created_at::date AS day, s.total AS revenue, s.gross_profit AS profit
         FROM aza_app.sales s
         WHERE s.status <> 'returned'
           AND ($1::date IS NULL OR s.created_at >= $1::date)
           AND ($2::date IS NULL OR s.created_at < ($2::date + INTERVAL '1 day'))
         UNION ALL
         SELECT s.created_at::date, -r.amount, -(r.amount-r.cost_amount)
         FROM aza_app.sale_returns r JOIN aza_app.sales s ON s.id=r.sale_id
         WHERE ($1::date IS NULL OR s.created_at >= $1::date)
           AND ($2::date IS NULL OR s.created_at < ($2::date + INTERVAL '1 day'))
       )
       SELECT day, SUM(revenue) AS revenue, SUM(profit) AS gross_profit
       FROM movements GROUP BY day ORDER BY day`,
      [from, to]
    );
  }

  async function topProducts(options = {}) {
    const [from, to] = range(options);
    const limit = Math.max(1, Math.min(100, Math.trunc(Number(options.limit) || 10)));
    return database.many(
      `WITH sold AS (
         SELECT si.product_id, si.name_snapshot, SUM(si.quantity) AS quantity,
           SUM(si.line_total) AS revenue, SUM(si.line_cost) AS cost
         FROM aza_app.sale_items si JOIN aza_app.sales s ON s.id=si.sale_id
         WHERE s.status <> 'returned'
           AND ($1::date IS NULL OR s.created_at >= $1::date)
           AND ($2::date IS NULL OR s.created_at < ($2::date + INTERVAL '1 day'))
         GROUP BY si.product_id,si.name_snapshot
       ), returned AS (
         SELECT r.product_id,SUM(r.quantity) AS quantity,SUM(r.amount) AS revenue,
           SUM(r.cost_amount) AS cost
         FROM aza_app.sale_returns r JOIN aza_app.sales s ON s.id=r.sale_id
         WHERE ($1::date IS NULL OR s.created_at >= $1::date)
           AND ($2::date IS NULL OR s.created_at < ($2::date + INTERVAL '1 day'))
         GROUP BY r.product_id
       )
       SELECT sold.product_id,sold.name_snapshot,
         sold.quantity-COALESCE(returned.quantity,0) AS quantity,
         sold.revenue-COALESCE(returned.revenue,0) AS revenue,
         sold.cost-COALESCE(returned.cost,0) AS cost,
         (sold.revenue-COALESCE(returned.revenue,0))-(sold.cost-COALESCE(returned.cost,0)) AS profit
       FROM sold LEFT JOIN returned ON returned.product_id=sold.product_id
       ORDER BY revenue DESC LIMIT $3`,
      [from, to, limit]
    );
  }

  async function byCategory(options = {}) {
    const [from, to] = range(options);
    return database.many(
      `WITH sold AS (
         SELECT si.product_id,SUM(si.quantity) AS quantity,SUM(si.line_total) AS revenue,
           SUM(si.line_cost) AS cost
         FROM aza_app.sale_items si JOIN aza_app.sales s ON s.id=si.sale_id
         WHERE s.status <> 'returned'
           AND ($1::date IS NULL OR s.created_at >= $1::date)
           AND ($2::date IS NULL OR s.created_at < ($2::date + INTERVAL '1 day'))
         GROUP BY si.product_id
       ), returned AS (
         SELECT r.product_id,SUM(r.quantity) AS quantity,SUM(r.amount) AS revenue,
           SUM(r.cost_amount) AS cost
         FROM aza_app.sale_returns r JOIN aza_app.sales s ON s.id=r.sale_id
         WHERE ($1::date IS NULL OR s.created_at >= $1::date)
           AND ($2::date IS NULL OR s.created_at < ($2::date + INTERVAL '1 day'))
         GROUP BY r.product_id
       )
       SELECT c.id AS category_id,c.name_ar,
         SUM(COALESCE(s.quantity,0)-COALESCE(r.quantity,0)) AS quantity,
         SUM(COALESCE(s.revenue,0)-COALESCE(r.revenue,0)) AS revenue,
         SUM(COALESCE(s.cost,0)-COALESCE(r.cost,0)) AS cost,
         SUM((COALESCE(s.revenue,0)-COALESCE(r.revenue,0))-
             (COALESCE(s.cost,0)-COALESCE(r.cost,0))) AS profit
       FROM sold x FULL OUTER JOIN returned r ON r.product_id=x.product_id
       JOIN aza_app.products p ON p.id=COALESCE(x.product_id,r.product_id)
       LEFT JOIN aza_app.categories c ON c.id=p.category_id
       LEFT JOIN sold s ON s.product_id=p.id
       GROUP BY c.id,c.name_ar ORDER BY revenue DESC`,
      [from, to]
    );
  }

  return Object.freeze({ summary, daily, topProducts, byCategory });
}

module.exports = { createReportsRepository };
