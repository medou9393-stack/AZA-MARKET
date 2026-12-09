'use strict';

const assert = require('node:assert/strict');
const { createOrdersRepository } = require('./orders.repository');

async function main() {
  const calls = [];
  const database = {
    async transaction() { throw new Error('not used'); },
    async one(sql, values) {
      calls.push({ method: 'one', sql, values });
      if (sql.includes('WHERE id=$1 AND user_id=$2')) {
        return values[1] === 7 ? { id: values[0], user_id: values[1], order_number: 'AZA-7' } : null;
      }
      return null;
    },
    async many(sql, values) {
      calls.push({ method: 'many', sql, values });
      if (sql.includes('SELECT id,order_number,status,fulfillment')) return [{ id: 1, order_number: 'AZA-1' }];
      if (sql.includes('aza_app.order_items')) return [{ name_snapshot: 'تفاح' }];
      if (sql.includes('aza_app.order_events')) return [{ status: 'NEW' }];
      return [];
    }
  };
  const repo = createOrdersRepository(database);
  await assert.rejects(repo.listCustomerOrders('bad'), error => error.status === 400);
  const list = await repo.listCustomerOrders(7, 9999);
  assert.equal(list.length, 1);
  assert.deepEqual(calls[0].values, [7, 200], 'history limit is capped and scoped to the authenticated user');

  const own = await repo.getCustomerOrder(1, 7);
  assert.equal(own.order.order_number, 'AZA-7');
  assert.equal(own.items[0].name_snapshot, 'تفاح');
  assert.equal(own.events[0].status, 'NEW');
  assert.deepEqual(calls.find(call => call.method === 'one').values, [1, 7]);

  const other = await repo.getCustomerOrder(1, 8);
  assert.equal(other, null);
  const invalid = await repo.getCustomerOrder('bad', 7);
  assert.equal(invalid, null);
  assert.equal(calls.filter(call => call.sql?.includes('aza_app.order_items')).length, 1,
    'unauthorized users cannot load item or event details');

  console.log('PASS PostgreSQL customer order ownership repository tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
