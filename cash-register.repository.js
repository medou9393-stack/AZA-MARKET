'use strict';

const { createAuditRepository } = require('./audit.repository');

function createCashRegisterRepository(database) {
  if (!database || typeof database.transaction !== 'function' || typeof database.one !== 'function' || typeof database.many !== 'function') {
    throw new TypeError('A transactional PostgreSQL database adapter is required');
  }
  const audit = createAuditRepository(database);
  const fail = (message,status=400) => Object.assign(new Error(message),{status});
  const amount = (value,{zero=false}={}) => {
    const n=Number(value);
    if(!Number.isFinite(n)||n<(zero?0:0.01)||n>999999999) throw fail('Invalid cash amount');
    return Math.round((n+Number.EPSILON)*100)/100;
  };
  const sessionId = value => {const n=Number(value);if(!Number.isSafeInteger(n)||n<=0)throw fail('Invalid cash session');return n;};
  async function getOpenSession() {
    const session=await database.one("SELECT id,opened_by,opening_cash,status,opened_at FROM aza_app.cash_sessions WHERE status='open'");
    if(!session)return null;
    return withSummary(session);
  }
  async function withSummary(session) {
    const totals=await database.one(
      "SELECT COALESCE((SELECT SUM(s.paid-s.change_amount) FROM aza_app.sales s WHERE s.payment_method='cash' AND s.created_at >= $1 AND s.created_at <= COALESCE($2,clock_timestamp()) AND s.status IN ('completed','partial_return','returned')),0) AS cash_sales, COALESCE((SELECT SUM(r.amount) FROM aza_app.sale_returns r JOIN aza_app.sales s ON s.id=r.sale_id WHERE r.refund_method='cash' AND r.created_at >= $1 AND r.created_at <= COALESCE($2,clock_timestamp())),0) AS cash_refunds, COALESCE((SELECT SUM(cp.amount) FROM aza_app.customer_payments cp WHERE cp.method='cash' AND cp.created_at >= $1 AND cp.created_at <= COALESCE($2,clock_timestamp())),0) AS cash_customer_payments, COALESCE((SELECT SUM(sp.amount) FROM aza_app.supplier_payments sp WHERE sp.method='cash' AND sp.created_at >= $1 AND sp.created_at <= COALESCE($2,clock_timestamp())),0) AS cash_supplier_payments, COALESCE((SELECT SUM(e.amount) FROM aza_app.expenses e WHERE e.payment_method='cash' AND e.created_at >= $1 AND e.created_at <= COALESCE($2,clock_timestamp())),0) AS cash_expenses, COALESCE((SELECT SUM(m.amount) FILTER (WHERE m.direction='in') FROM aza_app.cash_movements m WHERE m.session_id=$3),0) AS cash_in, COALESCE((SELECT SUM(m.amount) FILTER (WHERE m.direction='out') FROM aza_app.cash_movements m WHERE m.session_id=$3),0) AS cash_out",
      [session.opened_at,session.closed_at??null,session.id]);
    const cashSales=Number(totals.cash_sales||0),cashRefunds=Number(totals.cash_refunds||0);
    const customerPayments=Number(totals.cash_customer_payments||0),supplierPayments=Number(totals.cash_supplier_payments||0);
    const expenses=Number(totals.cash_expenses||0),cashIn=Number(totals.cash_in||0),cashOut=Number(totals.cash_out||0);
    const expected=Math.round((Number(session.opening_cash)+cashSales-cashRefunds+customerPayments-supplierPayments-expenses+cashIn-cashOut+Number.EPSILON)*100)/100;
    return {...session,cash_sales:cashSales,cash_refunds:cashRefunds,cash_customer_payments:customerPayments,cash_supplier_payments:supplierPayments,cash_expenses:expenses,cash_in:cashIn,cash_out:cashOut,expected_cash:expected};
  }
  async function openSession(input={}) {
    const opening=amount(input.openingCash,{zero:true}),actor=Number(input.actorUserId);
    if(!Number.isSafeInteger(actor)||actor<=0)throw fail('Invalid cashier');
    return database.transaction(async tx=>{
      const existing=await tx.one("SELECT id FROM aza_app.cash_sessions WHERE status='open' FOR UPDATE");
      if(existing)throw fail('A cash shift is already open',409);
      const session=await tx.one("INSERT INTO aza_app.cash_sessions(opened_by,opening_cash) VALUES($1,$2) RETURNING id,opened_by,opening_cash,status,opened_at",[actor,opening]);
      await audit.recordInTransaction(tx,{actorUserId:actor,action:'cash_session.opened',entityType:'cash_session',entityId:session.id,details:{openingCash:opening}});
      return session;
    });
  }
  async function recordMovement(input={}) {
    const id=sessionId(input.sessionId),value=amount(input.amount),direction=input.direction;
    if(!['in','out'].includes(direction))throw fail('Invalid cash movement direction');
    const reason=String(input.reason||'').trim().slice(0,240);if(reason.length<3)throw fail('A movement reason is required');
    const actor=Number(input.actorUserId);if(!Number.isSafeInteger(actor)||actor<=0)throw fail('Invalid cashier');
    return database.transaction(async tx=>{
      const session=await tx.one("SELECT id FROM aza_app.cash_sessions WHERE id=$1 AND status='open' FOR UPDATE",[id]);
      if(!session)throw fail('Cash shift is not open',409);
      const movement=await tx.one("INSERT INTO aza_app.cash_movements(session_id,actor_user_id,direction,amount,reason) VALUES($1,$2,$3,$4,$5) RETURNING id,session_id,direction,amount,reason,created_at",[id,actor,direction,value,reason]);
      await audit.recordInTransaction(tx,{actorUserId:actor,action:'cash_movement.recorded',entityType:'cash_movement',entityId:movement.id,details:{sessionId:id,direction,amount:value,reason}});
      return movement;
    });
  }
  async function closeSession(input={}) {
    const id=sessionId(input.sessionId),counted=amount(input.countedCash,{zero:true}),actor=Number(input.actorUserId);
    if(!Number.isSafeInteger(actor)||actor<=0)throw fail('Invalid cashier');
    return database.transaction(async tx=>{
      const session=await tx.one("SELECT id,opened_by,opening_cash,status,opened_at FROM aza_app.cash_sessions WHERE id=$1 FOR UPDATE",[id]);
      if(!session||session.status!=='open')throw fail('Cash shift is not open',409);
      // Capture the cutoff only after acquiring the session lock. Cash-affecting
      // transactions take the same lock, so close waits for them and includes
      // every committed movement up to this exact timestamp.
      const cutoffRow = await tx.one('SELECT clock_timestamp() AS cutoff');
      const cutoff = cutoffRow.cutoff;
      const totals=await tx.one(
        "SELECT COALESCE((SELECT SUM(s.paid-s.change_amount) FROM aza_app.sales s WHERE s.payment_method='cash' AND s.created_at >= $1 AND s.created_at <= $2 AND s.status IN ('completed','partial_return','returned')),0) AS cash_sales, COALESCE((SELECT SUM(r.amount) FROM aza_app.sale_returns r JOIN aza_app.sales s ON s.id=r.sale_id WHERE r.refund_method='cash' AND r.created_at >= $1 AND r.created_at <= $2),0) AS cash_refunds, COALESCE((SELECT SUM(cp.amount) FROM aza_app.customer_payments cp WHERE cp.method='cash' AND cp.created_at >= $1 AND cp.created_at <= $2),0) AS cash_customer_payments, COALESCE((SELECT SUM(sp.amount) FROM aza_app.supplier_payments sp WHERE sp.method='cash' AND sp.created_at >= $1 AND sp.created_at <= $2),0) AS cash_supplier_payments, COALESCE((SELECT SUM(e.amount) FROM aza_app.expenses e WHERE e.payment_method='cash' AND e.created_at >= $1 AND e.created_at <= $2),0) AS cash_expenses, COALESCE((SELECT SUM(m.amount) FILTER (WHERE m.direction='in') FROM aza_app.cash_movements m WHERE m.session_id=$3),0) AS cash_in, COALESCE((SELECT SUM(m.amount) FILTER (WHERE m.direction='out') FROM aza_app.cash_movements m WHERE m.session_id=$3),0) AS cash_out",
        [session.opened_at,cutoff,id]);
      const expected=Math.round((Number(session.opening_cash)+Number(totals.cash_sales)-Number(totals.cash_refunds)+Number(totals.cash_customer_payments)-Number(totals.cash_supplier_payments)-Number(totals.cash_expenses)+Number(totals.cash_in)-Number(totals.cash_out)+Number.EPSILON)*100)/100;
      const variance=Math.round((counted-expected+Number.EPSILON)*100)/100;
      const closed=await tx.one("UPDATE aza_app.cash_sessions SET closed_by=$1,expected_cash=$2,counted_cash=$3,variance=$4,status='closed',closed_at=$6 WHERE id=$5 AND status='open' RETURNING id,opened_by,closed_by,opening_cash,expected_cash,counted_cash,variance,status,opened_at,closed_at",[actor,expected,counted,variance,id,cutoff]);
      await audit.recordInTransaction(tx,{actorUserId:actor,action:'cash_session.closed',entityType:'cash_session',entityId:id,details:{expectedCash:expected,countedCash:counted,variance}});
      return {...closed,cash_sales:Number(totals.cash_sales),cash_refunds:Number(totals.cash_refunds),cash_customer_payments:Number(totals.cash_customer_payments),cash_supplier_payments:Number(totals.cash_supplier_payments),cash_expenses:Number(totals.cash_expenses),cash_in:Number(totals.cash_in),cash_out:Number(totals.cash_out)};
    });
  }
  async function listSessions({limit=50}={}) {
    const safe=Math.max(1,Math.min(200,Math.trunc(Number(limit)||50)));
    return database.many("SELECT id,opened_by,closed_by,opening_cash,expected_cash,counted_cash,variance,status,opened_at,closed_at FROM aza_app.cash_sessions ORDER BY opened_at DESC,id DESC LIMIT $1",[safe]);
  }
  async function listMovements(id) {
    return database.many("SELECT id,session_id,actor_user_id,direction,amount,reason,created_at FROM aza_app.cash_movements WHERE session_id=$1 ORDER BY created_at DESC,id DESC LIMIT 200",[sessionId(id)]);
  }
  return Object.freeze({getOpenSession,openSession,recordMovement,closeSession,listSessions,listMovements});
}
module.exports={createCashRegisterRepository};
