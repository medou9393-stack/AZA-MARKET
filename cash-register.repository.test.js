'use strict';

const assert = require('node:assert/strict');
const { createCashRegisterRepository } = require('./cash-register.repository');

async function main() {
  let summarySql = '';
  const database = {
    async one(sql) {
      if (sql.includes("FROM aza_app.cash_sessions WHERE status='open'")) {
        return { id: 3, opened_by: 9, opening_cash: 50, status: 'open', opened_at: '2026-12-11T08:00:00Z', closed_at: null };
      }
      if (sql.includes('SUM(s.paid-s.change_amount)')) {
        summarySql = sql;
        return {
          cash_sales: 100,
          cash_refunds: 12.5,
          cash_customer_payments: 25,
          cash_supplier_payments: 8,
          cash_expenses: 10,
          cash_in: 5,
          cash_out: 2
        };
      }
      throw new Error('Unexpected database.one: ' + sql);
    },
    async many() { return []; },
    async transaction(work) { return work({ one: this.one.bind(this), query: async () => ({ rowCount: 1 }) }); }
  };
  const repository = createCashRegisterRepository(database);
  const session = await repository.getOpenSession();

  assert.equal(session.cash_refunds, 12.5);
  assert.equal(session.expected_cash, 147.5, 'expected drawer cash includes opening cash, cash sales, actual cash refunds, customer receipts, supplier payouts, expenses, and manual movements');
  assert.equal(session.cash_customer_payments, 25);
  assert.equal(session.cash_supplier_payments, 8);
  assert.equal(session.cash_expenses, 10);
  assert.equal(session.cash_in, 5);
  assert.equal(session.cash_out, 2);
  assert.match(summarySql, /s\.payment_method='cash'/, 'only cash sales enter the drawer');
  assert.match(summarySql, /r\.refund_method='cash'/, 'only actual cash refunds leave the drawer');
  assert.match(summarySql, /cp\.method='cash'/, 'only cash customer payments enter the drawer');
  assert.match(summarySql, /sp\.method='cash'/, 'only cash supplier payments leave the drawer');
  assert.match(summarySql, /e\.payment_method='cash'/, 'only cash expenses leave the drawer');
  assert.match(summarySql, /m\.session_id=\$3/, 'manual movements are scoped to this cash session');
  assert.doesNotMatch(summarySql, /s\.payment_method='cash' AND r\.created_at/, 'refund method is not inferred from the original sale payment');

  console.log('PASS PostgreSQL cash register refund-method reconciliation tests');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
