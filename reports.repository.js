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
        COALESCE(SUM(cost_total),0) AS cogs, COUNT(*)::int AS sales_count,
        COALESCE(SUM(CASE WHEN coupon_code<>'' THEN discount ELSE 0 END),0) AS coupon_discounts
       FROM aza_app.sales
       WHERE ($1::date IS NULL OR created_at >= $1::date)
         AND ($2::date IS NULL OR created_at < ($2::date + INTERVAL '1 day'))`,
      [from, to]
    );
    const returns = await database.one(
      `SELECT COALESCE(SUM(r.amount),0) AS returns,
        COALESCE(SUM(CASE WHEN r.restock IS TRUE THEN r.cost_amount ELSE 0 END),0) AS returned_cost
       FROM aza_app.sale_returns r JOIN aza_app.sales s ON s.id=r.sale_id
       WHERE ($1::date IS NULL OR r.created_at >= $1::date)
         AND ($2::date IS NULL OR r.created_at < ($2::date + INTERVAL '1 day'))`,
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
      coupon_discounts: Number(sales.coupon_discounts || 0),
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
         WHERE ($1::date IS NULL OR s.created_at >= $1::date)
           AND ($2::date IS NULL OR s.created_at < ($2::date + INTERVAL '1 day'))
         UNION ALL
         SELECT r.created_at::date, -r.amount, -(r.amount-CASE WHEN r.restock IS TRUE THEN r.cost_amount ELSE 0 END)
         FROM aza_app.sale_returns r JOIN aza_app.sales s ON s.id=r.sale_id
         WHERE ($1::date IS NULL OR r.created_at >= $1::date)
           AND ($2::date IS NULL OR r.created_at < ($2::date + INTERVAL '1 day'))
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
         SELECT si.product_id, MAX(si.name_snapshot) AS name_snapshot, SUM(si.quantity) AS quantity,
           SUM(si.line_total) AS revenue, SUM(si.line_cost) AS cost
         FROM aza_app.sale_items si JOIN aza_app.sales s ON s.id=si.sale_id
         WHERE ($1::date IS NULL OR s.created_at >= $1::date)
           AND ($2::date IS NULL OR s.created_at < ($2::date + INTERVAL '1 day'))
         GROUP BY si.product_id
       ), returned AS (
         SELECT r.product_id,SUM(r.quantity) AS quantity,SUM(r.amount) AS revenue,
           SUM(CASE WHEN r.restock IS TRUE THEN r.cost_amount ELSE 0 END) AS cost
         FROM aza_app.sale_returns r JOIN aza_app.sales s ON s.id=r.sale_id
         WHERE ($1::date IS NULL OR r.created_at >= $1::date)
           AND ($2::date IS NULL OR r.created_at < ($2::date + INTERVAL '1 day'))
         GROUP BY r.product_id
       )
       SELECT COALESCE(sold.product_id,returned.product_id) AS product_id,
         COALESCE(sold.name_snapshot,p.name_ar) AS name_snapshot,
         COALESCE(sold.quantity,0)-COALESCE(returned.quantity,0) AS quantity,
         COALESCE(sold.revenue,0)-COALESCE(returned.revenue,0) AS revenue,
         COALESCE(sold.cost,0)-COALESCE(returned.cost,0) AS cost,
         (COALESCE(sold.revenue,0)-COALESCE(returned.revenue,0))-
           (COALESCE(sold.cost,0)-COALESCE(returned.cost,0)) AS profit
       FROM sold FULL OUTER JOIN returned ON returned.product_id=sold.product_id
       LEFT JOIN aza_app.products p ON p.id=COALESCE(sold.product_id,returned.product_id)
       ORDER BY revenue DESC LIMIT $3`,
      [from, to, limit]
    );
  }

  async function byCategory(options = {}) {
    const [from, to] = range(options);
    return database.many(
      `WITH movements AS (
         SELECT si.product_id, SUM(si.quantity) AS quantity,
           SUM(si.line_total) AS revenue, SUM(si.line_cost) AS cost
         FROM aza_app.sale_items si JOIN aza_app.sales s ON s.id=si.sale_id
         WHERE ($1::date IS NULL OR s.created_at >= $1::date)
           AND ($2::date IS NULL OR s.created_at < ($2::date + INTERVAL '1 day'))
         GROUP BY si.product_id
         UNION ALL
         SELECT r.product_id, -SUM(r.quantity), -SUM(r.amount), -SUM(CASE WHEN r.restock IS TRUE THEN r.cost_amount ELSE 0 END)
         FROM aza_app.sale_returns r JOIN aza_app.sales s ON s.id=r.sale_id
         WHERE ($1::date IS NULL OR r.created_at >= $1::date)
           AND ($2::date IS NULL OR r.created_at < ($2::date + INTERVAL '1 day'))
         GROUP BY r.product_id
       ), net AS (
         SELECT product_id,SUM(quantity) AS quantity,SUM(revenue) AS revenue,SUM(cost) AS cost
         FROM movements GROUP BY product_id
       )
       SELECT c.id AS category_id,c.name_ar,
         SUM(net.quantity) AS quantity,SUM(net.revenue) AS revenue,
         SUM(net.cost) AS cost,SUM(net.revenue-net.cost) AS profit
       FROM net JOIN aza_app.products p ON p.id=net.product_id
       LEFT JOIN aza_app.categories c ON c.id=p.category_id
       GROUP BY c.id,c.name_ar ORDER BY revenue DESC`,
      [from, to]
    );
  }

  return Object.freeze({ summary, daily, topProducts, byCategory });
}

module.exports = { createReportsRepository };
