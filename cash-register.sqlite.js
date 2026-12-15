'use strict';

const { db, transaction } = require('./database');

const round = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const money = (value, label) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100000000) throw Object.assign(new Error('قيمة نقدية غير صالحة: ' + label), { status: 400 });
  return round(n);
};

function totals(session) {
  const t = db.prepare(`SELECT
    COALESCE((SELECT SUM(s.paid-s.change_amount) FROM sales s WHERE s.id > ? AND s.payment_method='cash' AND s.status IN ('completed','partial_return','returned')),0) AS cash_sales,
    COALESCE((SELECT SUM(r.amount) FROM sale_returns r WHERE r.id > ? AND r.refund_method='cash'),0) AS cash_refunds,
    COALESCE((SELECT SUM(p.amount) FROM customer_payments p WHERE p.id > ? AND p.method='cash'),0) AS customer_payments,
    COALESCE((SELECT SUM(p.amount) FROM supplier_payments p WHERE p.id > ? AND p.method='cash'),0) AS supplier_payments,
    COALESCE((SELECT SUM(e.amount) FROM expenses e WHERE e.id > ? AND e.payment_method='cash'),0) AS cash_expenses,
    COALESCE((SELECT SUM(m.amount) FROM cash_movements m WHERE m.session_id=? AND m.direction='in'),0) AS cash_in,
    COALESCE((SELECT SUM(m.amount) FROM cash_movements m WHERE m.session_id=? AND m.direction='out'),0) AS cash_out
  `).get(session.sales_start_id,session.returns_start_id,session.customer_payments_start_id,
    session.supplier_payments_start_id,session.expenses_start_id,session.id,session.id);
  const result = Object.fromEntries(Object.entries(t).map(([k,v]) => [k,round(v)]));
  result.expected_cash = round(Number(session.opening_cash) + result.cash_sales - result.cash_refunds
    + result.customer_payments - result.supplier_payments - result.cash_expenses
    + result.cash_in - result.cash_out);
  return result;
}

function getOpenSession() {
  const session = db.prepare("SELECT * FROM cash_sessions WHERE status='open' ORDER BY id DESC LIMIT 1").get();
  return session ? { ...session, ...totals(session) } : null;
}

function openSession({ openingCash, actorUserId, audit }) {
  const amount = money(openingCash,'رصيد بداية الصندوق');
  return transaction(() => {
    if (db.prepare("SELECT id FROM cash_sessions WHERE status='open'").get()) throw Object.assign(new Error('كاينة وردية صندوق مفتوحة بالفعل'), { status: 409 });
    const watermarks = {
      sales_start_id: db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM sales').get().id,
      returns_start_id: db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM sale_returns').get().id,
      customer_payments_start_id: db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM customer_payments').get().id,
      supplier_payments_start_id: db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM supplier_payments').get().id,
      expenses_start_id: db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM expenses').get().id
    };
    const row = db.prepare(`INSERT INTO cash_sessions
      (opening_cash,opened_by,sales_start_id,returns_start_id,customer_payments_start_id,supplier_payments_start_id,expenses_start_id)
      VALUES (?,?,?,?,?,?,?)`).run(amount,actorUserId||null,watermarks.sales_start_id,watermarks.returns_start_id,
      watermarks.customer_payments_start_id,watermarks.supplier_payments_start_id,watermarks.expenses_start_id);
    const session = db.prepare('SELECT * FROM cash_sessions WHERE id=?').get(row.lastInsertRowid);
    if (typeof audit === 'function') audit(session);
    return { ...session, ...totals(session) };
  });
}

function recordMovement({ sessionId, direction, amount, reason, actorUserId, audit }) {
  const value = money(amount,'الحركة');
  const note = String(reason||'').trim().slice(0,240);
  if (!['in','out'].includes(direction) || value <= 0 || note.length < 2) throw Object.assign(new Error('بيانات حركة الصندوق غير صالحة'), { status: 400 });
  return transaction(() => {
    const session = db.prepare("SELECT * FROM cash_sessions WHERE id=? AND status='open'").get(sessionId);
    if (!session) throw Object.assign(new Error('الوردية غير مفتوحة'), { status: 409 });
    const row = db.prepare('INSERT INTO cash_movements (session_id,direction,amount,reason,actor_user_id) VALUES (?,?,?,?,?)').run(session.id,direction,value,note,actorUserId||null);
    const movement = db.prepare('SELECT * FROM cash_movements WHERE id=?').get(row.lastInsertRowid);
    if (typeof audit === 'function') audit(movement);
    return movement;
  });
}

function closeSession({ sessionId, countedCash, actorUserId, audit }) {
  const counted = money(countedCash,'النقدية المعدودة');
  return transaction(() => {
    const session = db.prepare("SELECT * FROM cash_sessions WHERE id=? AND status='open'").get(sessionId);
    if (!session) throw Object.assign(new Error('الوردية غير مفتوحة'), { status: 409 });
    const summary = totals(session);
    const variance = round(counted-summary.expected_cash);
    db.prepare("UPDATE cash_sessions SET status='closed',closing_cash=?,expected_cash=?,variance=?,closed_by=?,closed_at=datetime('now') WHERE id=? AND status='open'")
      .run(counted,summary.expected_cash,variance,actorUserId||null,session.id);
    const closed = db.prepare('SELECT * FROM cash_sessions WHERE id=?').get(session.id);
    if (typeof audit === 'function') audit({ ...closed, ...summary });
    return { ...closed, ...summary, closing_cash:counted, variance };
  });
}

module.exports = { getOpenSession, openSession, recordMovement, closeSession };
