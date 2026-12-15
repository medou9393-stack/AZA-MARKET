'use strict';

const { db } = require('./database');

function periodRange(period, anchor) {
  const end = new Date(`${anchor || new Date().toISOString().slice(0, 10)}T23:59:59`);
  const start = new Date(end);
  if (period === 'day') start.setHours(0, 0, 0, 0);
  else if (period === 'week') { start.setDate(start.getDate() - 6); start.setHours(0, 0, 0, 0); }
  else { start.setDate(1); start.setHours(0, 0, 0, 0); }
  return { start: start.toISOString(), end: end.toISOString() };
}

function financialSummary(where = '', params = []) {
  const sales = db.prepare(`SELECT COALESCE(SUM(s.total),0) AS revenue, COALESCE(SUM(s.cost_total),0) AS cogs,
    COALESCE(SUM(CASE WHEN s.coupon_code<>'' THEN s.discount ELSE 0 END),0) AS coupon_discounts,
    COUNT(*) AS count FROM sales s WHERE 1=1 ${where}`).get(...params);
  const returnWhere = where.replaceAll('s.created_at', 'r.created_at');
  const returns = db.prepare(`SELECT COALESCE(SUM(r.amount),0) AS revenue, COALESCE(SUM(CASE WHEN r.restock=1 THEN r.cost_amount ELSE 0 END),0) AS cogs
    FROM sale_returns r WHERE 1=1 ${returnWhere}`).get(...params);
  const expenseWhere = where.replaceAll('s.created_at', 'e.expense_date').replace(/s\.status\s*!=\s*'returned'/g, '1=1');
  const expenses = db.prepare(`SELECT COALESCE(SUM(e.amount),0) AS total FROM expenses e WHERE 1=1 ${expenseWhere}`).get(...params);
  const netRevenue = sales.revenue - returns.revenue;
  const netCogs = sales.cogs - returns.cogs;
  const gross = netRevenue - netCogs;
  return {
    revenue: netRevenue,
    returns: returns.revenue,
    cogs: netCogs,
    gross_profit: gross,
    expenses: expenses.total,
    net_profit: gross - expenses.total,
    coupon_discounts: sales.coupon_discounts,
    sales_count: sales.count,
    average_sale: sales.count ? netRevenue / sales.count : 0
  };
}

function dashboard() {
  const today = financialSummary("AND date(s.created_at)=date('now')");
  const month = financialSummary("AND date(s.created_at)>=date('now','start of month')");
  const summary = db.prepare(`SELECT
    (SELECT COUNT(*) FROM orders) AS total_orders,
    (SELECT COUNT(*) FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')) AS pending_orders,
    (SELECT COUNT(*) FROM orders WHERE status='NEW') AS new_orders,
    (SELECT COALESCE(SUM(stock*purchase_price),0) FROM products WHERE active=1) AS inventory_value,
    (SELECT COUNT(*) FROM products WHERE active=1 AND stock-reserved<=low_stock_threshold) AS low_stock,
    (SELECT COUNT(*) FROM products WHERE active=1 AND expiry_date IS NOT NULL AND expiry_date<=date('now','+14 days')) AS expiry_alerts,
    (SELECT COALESCE(SUM(balance),0) FROM suppliers WHERE active=1) AS supplier_balance
  `).get();
  const chart = db.prepare(`WITH days(day) AS (
    SELECT date('now','-6 days') UNION ALL SELECT date('now','-5 days') UNION ALL SELECT date('now','-4 days')
    UNION ALL SELECT date('now','-3 days') UNION ALL SELECT date('now','-2 days') UNION ALL SELECT date('now','-1 days') UNION ALL SELECT date('now')
  ) SELECT days.day,
    COALESCE(SUM(s.total),0) - COALESCE((SELECT SUM(r.amount) FROM sale_returns r WHERE date(r.created_at)=days.day),0) AS total
    FROM days LEFT JOIN sales s ON date(s.created_at)=days.day GROUP BY days.day ORDER BY days.day`).all();
  const top = db.prepare(`SELECT si.name_snapshot, SUM(si.quantity) AS qty, SUM(si.line_total) AS revenue
    FROM sale_items si JOIN sales s ON s.id=si.sale_id
    WHERE date(s.created_at)=date('now') GROUP BY si.product_id ORDER BY revenue DESC LIMIT 5`).all();
  const lowProducts = db.prepare(`SELECT * FROM products WHERE active=1 AND stock-reserved<=low_stock_threshold ORDER BY stock-reserved ASC LIMIT 8`).all();
  const recentOrders = db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT 8').all();
  return { today, month, summary, chart, top, lowProducts, recentOrders };
}

function report(period = 'day', anchor) {
  const { start, end } = periodRange(period, anchor);
  const where = "AND datetime(s.created_at)>=datetime(?) AND datetime(s.created_at)<=datetime(?)";
  const summary = financialSummary(where, [start, end]);
  const byCategory = db.prepare(`WITH product_sales AS (
      SELECT si.product_id,SUM(si.quantity) AS qty,SUM(si.line_total) AS revenue,SUM(si.line_cost) AS cost
      FROM sale_items si JOIN sales s ON s.id=si.sale_id
      WHERE datetime(s.created_at)>=datetime(?) AND datetime(s.created_at)<=datetime(?) GROUP BY si.product_id
    ), product_returns AS (
      SELECT r.product_id,SUM(r.quantity) AS qty,SUM(r.amount) AS revenue,SUM(CASE WHEN r.restock=1 THEN r.cost_amount ELSE 0 END) AS cost
      FROM sale_returns r
      WHERE datetime(r.created_at)>=datetime(?) AND datetime(r.created_at)<=datetime(?) GROUP BY r.product_id
    ), ids AS (SELECT product_id FROM product_sales UNION SELECT product_id FROM product_returns)
    SELECT c.name_ar,
      SUM(COALESCE(ps.revenue,0)-COALESCE(pr.revenue,0)) AS revenue,
      SUM(COALESCE(ps.cost,0)-COALESCE(pr.cost,0)) AS cost,
      SUM((COALESCE(ps.revenue,0)-COALESCE(pr.revenue,0))-(COALESCE(ps.cost,0)-COALESCE(pr.cost,0))) AS profit,
      SUM(COALESCE(ps.qty,0)-COALESCE(pr.qty,0)) AS qty
    FROM ids i JOIN products p ON p.id=i.product_id LEFT JOIN categories c ON c.id=p.category_id
    LEFT JOIN product_sales ps ON ps.product_id=i.product_id LEFT JOIN product_returns pr ON pr.product_id=i.product_id
    GROUP BY c.id ORDER BY revenue DESC`).all(start, end, start, end);
  const topProducts = db.prepare(`WITH product_sales AS (
      SELECT si.product_id,si.name_snapshot,SUM(si.quantity) AS qty,SUM(si.line_total) AS revenue,SUM(si.line_cost) AS cost
      FROM sale_items si JOIN sales s ON s.id=si.sale_id
      WHERE datetime(s.created_at)>=datetime(?) AND datetime(s.created_at)<=datetime(?) GROUP BY si.product_id
    ), product_returns AS (
      SELECT r.product_id,SUM(r.quantity) AS qty,SUM(r.amount) AS revenue,SUM(CASE WHEN r.restock=1 THEN r.cost_amount ELSE 0 END) AS cost
      FROM sale_returns r
      WHERE datetime(r.created_at)>=datetime(?) AND datetime(r.created_at)<=datetime(?) GROUP BY r.product_id
    ), ids AS (SELECT product_id FROM product_sales UNION SELECT product_id FROM product_returns)
    SELECT COALESCE(ps.name_snapshot,p.name_ar) AS name_snapshot,
      SUM(COALESCE(ps.qty,0)-COALESCE(pr.qty,0)) AS qty,
      SUM(COALESCE(ps.revenue,0)-COALESCE(pr.revenue,0)) AS revenue,
      SUM((COALESCE(ps.revenue,0)-COALESCE(pr.revenue,0))-(COALESCE(ps.cost,0)-COALESCE(pr.cost,0))) AS profit
    FROM ids i LEFT JOIN products p ON p.id=i.product_id
    LEFT JOIN product_sales ps ON ps.product_id=i.product_id LEFT JOIN product_returns pr ON pr.product_id=i.product_id
    GROUP BY i.product_id ORDER BY revenue DESC LIMIT 10`).all(start, end, start, end);
  const daily = db.prepare(`WITH movements AS (
      SELECT date(s.created_at) AS day,s.total AS revenue,(s.total-s.cost_total) AS profit FROM sales s
      WHERE datetime(s.created_at)>=datetime(?) AND datetime(s.created_at)<=datetime(?)
      UNION ALL
      SELECT date(r.created_at),-r.amount,-(r.amount-CASE WHEN r.restock=1 THEN r.cost_amount ELSE 0 END) FROM sale_returns r
      WHERE datetime(r.created_at)>=datetime(?) AND datetime(r.created_at)<=datetime(?)
    ) SELECT day,SUM(revenue) AS revenue,SUM(profit) AS profit FROM movements GROUP BY day ORDER BY day`).all(start,end,start,end);
  const expenseRows = db.prepare(`SELECT * FROM expenses WHERE date(expense_date) BETWEEN date(?) AND date(?) ORDER BY expense_date DESC`).all(start.slice(0, 10), end.slice(0, 10));
  const paymentMethods = db.prepare(`SELECT payment_method AS method, COUNT(*) AS sales_count,
    COALESCE(SUM(paid-change_amount),0) AS collected FROM sales
    WHERE datetime(created_at)>=datetime(?) AND datetime(created_at)<=datetime(?)
    GROUP BY payment_method ORDER BY collected DESC`).all(start,end);
  const cashFlow = db.prepare(`SELECT
    COALESCE((SELECT SUM(paid-change_amount) FROM sales WHERE payment_method='cash' AND datetime(created_at)>=datetime(?) AND datetime(created_at)<=datetime(?)),0) AS cash_sales,
    COALESCE((SELECT SUM(amount) FROM customer_payments WHERE method='cash' AND datetime(created_at)>=datetime(?) AND datetime(created_at)<=datetime(?)),0) AS customer_cash_in,
    COALESCE((SELECT SUM(amount) FROM sale_returns WHERE refund_method='cash' AND datetime(created_at)>=datetime(?) AND datetime(created_at)<=datetime(?)),0) AS cash_refunds,
    COALESCE((SELECT SUM(amount) FROM supplier_payments WHERE method='cash' AND datetime(created_at)>=datetime(?) AND datetime(created_at)<=datetime(?)),0) AS supplier_cash_out,
    COALESCE((SELECT SUM(amount) FROM expenses WHERE payment_method='cash' AND date(expense_date) BETWEEN date(?) AND date(?)),0) AS cash_expenses,
    COALESCE((SELECT SUM(amount) FROM cash_movements WHERE direction='in' AND datetime(created_at)>=datetime(?) AND datetime(created_at)<=datetime(?)),0) AS manual_cash_in,
    COALESCE((SELECT SUM(amount) FROM cash_movements WHERE direction='out' AND datetime(created_at)>=datetime(?) AND datetime(created_at)<=datetime(?)),0) AS manual_cash_out
  `).get(start,end,start,end,start,end,start,end,start.slice(0,10),end.slice(0,10),start,end,start,end);
  cashFlow.net_cash_movement = cashFlow.cash_sales + cashFlow.customer_cash_in - cashFlow.cash_refunds
    - cashFlow.supplier_cash_out - cashFlow.cash_expenses + cashFlow.manual_cash_in - cashFlow.manual_cash_out;
  for (const key of Object.keys(cashFlow)) cashFlow[key] = Math.round((Number(cashFlow[key])+Number.EPSILON)*100)/100;
  // Show complete drawer reconciliations for shifts that overlap the selected report period.
  // Shift totals are deliberately not prorated: the cash register page remains the source of truth
  // for an open shift's live expected balance.
  const cashSessions = db.prepare(`SELECT id, opened_at, closed_at, opening_cash, expected_cash,
      closing_cash, variance, status
    FROM cash_sessions
    WHERE datetime(opened_at)<=datetime(?) AND (closed_at IS NULL OR datetime(closed_at)>=datetime(?))
    ORDER BY opened_at DESC LIMIT 50`).all(end, start);
  return { period, anchor: anchor || new Date().toISOString().slice(0, 10), start, end, summary, byCategory, topProducts, daily, expenseRows, paymentMethods, cashFlow, cashSessions };
}

module.exports = { dashboard, report, periodRange };
