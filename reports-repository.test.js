'use strict';

const assert = require('node:assert/strict');
const { createReportsRepository } = require('./reports.repository');

function fakeDb() {
  const calls = [];
  return {
    calls,
    async one(sql, values) {
      calls.push({ kind: 'one', sql, values });
      if (sql.includes('AS cogs')) return { revenue: '1000', cogs: '600', sales_count: 4 };
      if (sql.includes('AS returned_cost')) return { returns: '100', returned_cost: '60' };
      if (sql.includes('AS expense_count')) return { expenses: '50', expense_count: 2 };
      throw new Error('Unexpected one query');
    },
    async many(sql, values) {
      calls.push({ kind: 'many', sql, values });
      if (sql.includes('WITH movements')) return [{ day: '2026-12-01', revenue: '300', gross_profit: '120' }];
      if (sql.includes('name_snapshot')) return [{ product_id: 1, name_snapshot: 'منتج', quantity: '2', revenue: '40', cost: '20', profit: '20' }];
      if (sql.includes('category_id')) return [{ category_id: 2, name_ar: 'خضر', quantity: '2', revenue: '40', cost: '20', profit: '20' }];
      throw new Error('Unexpected many query');
    }
  };
}

async function main() {
  assert.throws(() => createReportsRepository({}), /PostgreSQL database adapter/);
  const db = fakeDb();
  const reports = createReportsRepository(db);
  const summary = await reports.summary({ from: '2026-12-01', to: '2026-12-09' });
  assert.equal(summary.revenue, 900);
  assert.equal(summary.returns, 100);
  assert.equal(summary.cogs, 540);
  assert.equal(summary.gross_profit, 360);
  assert.equal(summary.expenses, 50);
  assert.equal(summary.net_profit, 310);
  assert.equal(summary.sales_count, 4);
  assert.equal(summary.average_sale, 225);
  const summaryReturnsQuery = db.calls.find(call => call.sql.includes('AS returned_cost')).sql;
  assert.ok(summaryReturnsQuery.includes('r.created_at'));
  assert.ok(summaryReturnsQuery.includes('r.restock IS TRUE'));
  assert.deepEqual((await reports.daily({ from: '2026-12-01' })).map(row => row.day), ['2026-12-01']);
  const dailyQuery = db.calls.find(call => call.sql.includes('WITH movements')).sql;
  assert.ok(dailyQuery.includes('r.created_at::date'));
  assert.ok(dailyQuery.includes('r.restock IS TRUE'));
  assert.equal((await reports.topProducts({ limit: 5 })).length, 1);
  assert.equal(db.calls.find(call => call.sql.includes('name_snapshot')).values[2], 5);
  assert.equal((await reports.byCategory({ to: '2026-12-09' })).length, 1);
  const productReturnsQuery = db.calls.find(call => call.sql.includes('name_snapshot')).sql;
  assert.ok(productReturnsQuery.includes('r.created_at'));
  assert.ok(productReturnsQuery.includes('FULL OUTER JOIN returned'), 'returns without a sale in the selected period remain visible');
  assert.ok(productReturnsQuery.includes('MAX(si.name_snapshot)'), 'multiple historical product names must be aggregated before joining returns');
  assert.ok(productReturnsQuery.includes('GROUP BY si.product_id'), 'sales are aggregated once per product');
  assert.ok(!productReturnsQuery.includes('GROUP BY si.product_id,si.name_snapshot'), 'historical names must not duplicate product return totals');
  const categoryReturnsQuery = db.calls.filter(call => call.sql.includes('WITH movements'))[1].sql;
  assert.ok(categoryReturnsQuery.includes('r.created_at'));
  await assert.rejects(reports.summary({ from: '2026-02-30' }), error => error.status === 400);
  await assert.rejects(reports.daily({ from: '2026-12-10', to: '2026-12-01' }), error => error.status === 400);
  assert.ok(db.calls.every(call => Array.isArray(call.values)));
  console.log('PASS PostgreSQL reports repository tests');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
