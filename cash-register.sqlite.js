'use strict';

const { db, transaction } = require('./database');

const round = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const money = (value, label) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100000000) throw Object.assign(new Error('قيمة نقدية غير صالحة: ' + label), { status: 400 });
  return round(n);
};

function totals(sessionId, openedAt, closedAt = null) {
  const t = db.prepare(`SELECT
    COALESCE((SELECT SUM(s.paid-s.change_amount) FROM sales s WHERE s.payment_method='cash' AND s.created_at >= ? AND s.created_at <= COALESCE(?,datetime('now')) AND s.status IN ('completed','partial_return','returned')),0) AS cash_sales,
    COALESCE((SELECT SUM(r.amount) FROM sale_returns r WHERE r.refund_method='cash' AND r.created_at >= ? AND r.created_at <= COALESCE(?,datetime('now'))),0) AS cash_refunds,
    COALESCE((SELECT SUM(p.amount) FROM customer_payments p WHERE p.method='cash' AND p.created_at >= ? AND p.created_at <= COALESCE(?,datetime('now'))),0) AS customer_payments,
    COALESCE((SELECT SUM(p.amount) FROM supplier_payments p WHERE p.method='cash' AND p.created_at >= ? AND p.created_at <= COALESCE(?,datetime('now'))),0) AS supplier_payments,
    COALESCE((SELECT SUM(e.amount) FROM expenses e WHERE e.payment_method='cash' AND e.created_at >= ? AND e.created_at <= COALESCE(?,datetime('now'))),0) AS cash_expenses,
    COALESCE((SELECT SUM(m.amount) FROM cash_movements m WHERE m.session_id=? AND m.direction='in'),0) AS cash_in,
    COALESCE((SELECT SUM(m.amount) FROM cash_movements m WHERE m.session_id=? AND m.direction='out'),0) AS cash_out
  `).get(openedAt,closedAt,openedAt,closedAt,openedAt,closedAt,openedAt,closedAt,openedAt,closedAt,sessionId,sessionId);
  const result = Object.fromEntries(Object.entries(t).map(([k,v]) => [k,round(v)]));
  result.expected_cash = round(Number(db.prepare('SELECT opening_cash FROM cash_sessions WHERE id=?').get(sessionId).opening_cash)
    + result.cash_sales - result.cash_refunds + result.customer_payments - result.supplier_payments
    - result.cash_expenses + result.cash_in - result.cash_out);
  return result;
}

function getOpenSession() {
  const session = db.prepare("SELECT * FROM cash_sessions WHERE status='open' ORDER BY id DESC LIMIT 1").get();
  return session ? { ...session, ...totals(session.id,session.opened_at) } : null;
}

function openSession({ openingCash, actorUserId, audit }) {
  const amount = money(openingCash,'رصيد بداية الصندوق');
  return transaction(() => {
    if (db.prepare("SELECT id FROM cash_sessions WHERE status='open'").get()) throw Object.assign(new Error('كاينة وردية صندوق مفتوحة بالفعل'), { status: 409 });
    const row = db.prepare('INSERT INTO cash_sessions (opening_cash,opened_by) VALUES (?,?)').run(amount,actorUserId||null);
    const session = db.prepare('SELECT * FROM cash_sessions WHERE id=?').get(row.lastInsertRowid);
    if (typeof audit === 'function') audit(session);
    return { ...session, ...totals(session.id,session.opened_at) };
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
    const summary = totals(session.id,session.opened_at);
    const variance = round(counted-summary.expected_cash);
    db.prepare("UPDATE cash_sessions SET status='closed',closing_cash=?,expected_cash=?,variance=?,closed_by=?,closed_at=datetime('now') WHERE id=? AND status='open'")
      .run(counted,summary.expected_cash,variance,actorUserId||null,session.id);
    const closed = db.prepare('SELECT * FROM cash_sessions WHERE id=?').get(session.id);
    if (typeof audit === 'function') audit({ ...closed, ...summary });
    return { ...closed, ...summary, closing_cash:counted, variance };
  });
}

module.exports = { getOpenSession, openSession, recordMovement, closeSession };
