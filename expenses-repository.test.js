'use strict';

const assert = require('node:assert/strict');
const { createExpensesRepository } = require('./expenses.repository');

function fakeDb() {
  const rows = [];
  const auditRows = [];
  let id = 1;
  let auditId = 1;
  return {
    rows,
    auditRows,
    async one(sql, values = []) {
      if (sql.startsWith('INSERT INTO aza_app.audit_log')) {
        const [actor_user_id, action, entity_type, entity_id, details, ip_address] = values;
        const row = { id: auditId++, actor_user_id, action, entity_type, entity_id, details: JSON.parse(details), ip_address };
        auditRows.push(row);
        return row;
      }
      if (sql.startsWith('SELECT id FROM aza_app.cash_sessions')) return { id: Number(values[0]) };
      if (sql.startsWith('INSERT INTO aza_app.expenses')) {
        const row = { id: id++, title: values[0], amount: values[1], category: values[2], expense_date: values[3] || '2026-12-09', payment_method: values[4], notes: values[5] };
        rows.push(row); return row;
      }
      if (sql.includes('FROM aza_app.expenses WHERE id=$1')) return rows.find(row => row.id === Number(values[0])) || null;
      if (sql.includes('SUM(amount)')) {
        const selected = rows.filter(row => (!values[0] || row.expense_date >= values[0]) && (!values[1] || row.expense_date <= values[1]));
        return { total: selected.reduce((sum, row) => sum + row.amount, 0), count: selected.length };
      }
      throw new Error('Unexpected one query: ' + sql);
    },
    async many(sql, values = []) {
      if (!sql.includes('FROM aza_app.expenses')) throw new Error('Unexpected many query: ' + sql);
      return rows.filter(row => (!values[0] || row.expense_date >= values[0]) && (!values[1] || row.expense_date <= values[1]) && (!values[2] || row.category === values[2])).slice(0, values[3]);
    },
    async transaction(work) { return work(this); }
  };
}

async function main() {
  assert.throws(() => createExpensesRepository({}), /transactional/);
  const db = fakeDb();
  const repo = createExpensesRepository(db);
  const rent = await repo.createExpense({ title: 'كراء المحل', amount: 2500, category: 'rent', expenseDate: '2026-12-01', paymentMethod: 'bank', actorUserId: 9 });
  await repo.createExpense({ title: 'الكهرباء', amount: 320, category: 'utilities', expenseDate: '2026-12-05', paymentMethod: 'cash', cashSessionId: 9 });
  await repo.createExpense({ title: 'النقل', amount: 80, category: 'transport', expenseDate: '2026-11-29' });
  assert.equal(db.auditRows.length, 3);
  assert.equal(db.auditRows[0].actor_user_id, 9);
  assert.equal(db.auditRows[0].action, 'expense.created');
  assert.equal(db.auditRows[0].entity_id, String(rent.id));
  assert.equal(rent.payment_method, 'bank');
  assert.equal(db.auditRows[0].details.paymentMethod, 'bank');
  assert.equal((await repo.getExpense(rent.id)).title, 'كراء المحل');
  assert.equal((await repo.listExpenses({ from: '2026-12-01', to: '2026-12-31' })).length, 2);
  assert.equal((await repo.listExpenses({ category: 'utilities' })).length, 1);
  assert.deepEqual(await repo.summarizeExpenses({ from: '2026-12-01', to: '2026-12-31' }), { total: 2820, count: 2 });
  await assert.rejects(repo.createExpense({ title: '', amount: 1 }), error => error.status === 400);
  await assert.rejects(repo.createExpense({ title: 'مصروف', amount: -5 }), error => error.status === 400);
  await assert.rejects(repo.createExpense({ title: 'مصروف', amount: 5, paymentMethod: 'bitcoin' }), error => error.status === 400);
  await assert.rejects(repo.listExpenses({ from: '2026-12-31', to: '2026-12-01' }), error => error.status === 400);
  await assert.rejects(repo.listExpenses({ from: 'not-a-date' }), error => error.status === 400);
  await assert.rejects(repo.listExpenses({ from: '2026-02-31' }), error => error.status === 400);
  console.log('PASS PostgreSQL expenses repository tests');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
