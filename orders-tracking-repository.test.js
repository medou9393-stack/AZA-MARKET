'use strict';

const assert = require('node:assert/strict');
const { createOrdersRepository } = require('./orders.repository');

async function main() {
  const calls = [];
  const database = {
    async transaction() { throw new Error('not used'); },
    async one(sql, values) {
      calls.push({ method: 'one', sql, values });
      if (sql.includes('FROM aza_app.orders WHERE order_number')) {
        return values[0] === 'AZA-123' && values[1] === '0612345678'
          ? { id: 12, order_number: 'AZA-123', phone: '0612345678', status: 'NEW' }
          : null;
      }
      return null;
    },
    async many(sql, values) {
      calls.push({ method: 'many', sql, values });
      if (sql.includes('aza_app.order_items')) return [{ name_snapshot: 'تفاح', quantity_ordered: '2', quantity_actual: '2', unit_snapshot: 'kg' }];
      if (sql.includes('aza_app.order_events')) return [{ status: 'NEW', note: 'تم الاستلام' }];
      return [];
    }
  };
  const repo = createOrdersRepository(database);
  assert.equal(await repo.getOrderForTracking('', '0612345678'), null);
  assert.equal(calls.length, 0, 'invalid tracking input does not query database');

  const found = await repo.getOrderForTracking(' AZA-123 ', '06 123-45678');
  assert.equal(found.order.id, 12);
  assert.equal(found.items[0].name_snapshot, 'تفاح');
  assert.equal(found.events[0].status, 'NEW');
  assert.deepEqual(calls[0].values, ['AZA-123', '0612345678']);
  assert.ok(calls[0].sql.includes('regexp_replace'), 'phone is normalized by PostgreSQL for exact comparison');
  assert.ok(calls.slice(1).every(call => call.values[0] === 12), 'item and event queries are scoped to the matched order');

  const missing = await repo.getOrderForTracking('AZA-123', '0699999999');
  assert.equal(missing, null);
  assert.equal(calls.length, 4, 'wrong phone does not reveal order details');

  console.log('PASS PostgreSQL order tracking repository tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
