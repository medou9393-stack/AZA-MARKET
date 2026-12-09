'use strict';

const assert = require('node:assert/strict');
const { createOrdersRepository } = require('./orders.repository');
const { createUsersRepository } = require('./users.repository');
const { createInventoryRepository } = require('./inventory.repository');

async function main() {
  const calls = [];
  const database = {
    async one(sql, values = []) {
      calls.push({ kind: 'one', sql, values });
      if (sql.includes('SELECT * FROM aza_app.orders')) return { id: 9, order_number: 'AZA-9' };
      return null;
    },
    async many(sql, values = []) {
      calls.push({ kind: 'many', sql, values });
      if (sql.includes('aza_app.order_items')) return [{ id: 1, name_snapshot: 'تفاح', quantity_ordered: '2' }];
      if (sql.includes('aza_app.order_events')) return [{ status: 'NEW', note: 'Created' }];
      if (sql.includes('aza_app.stock_movements')) return [{ id: 4, product_id: 3, type: 'purchase' }];
      if (sql.includes("role='customer'")) return [{ id: 7, name: 'Amina', phone: '0600' }];
      if (sql.includes('FROM aza_app.orders WHERE')) return [{ id: 9, order_number: 'AZA-9' }];
      return [];
    },
    async query(sql, values = []) { calls.push({ kind: 'query', sql, values }); return { rows: [], rowCount: 0 }; },
    async transaction(fn) { return fn(this); }
  };

  const orders = createOrdersRepository(database);
  const listed = await orders.listAdminOrders({ status: 'NEW', limit: 20 });
  assert.equal(listed[0].order_number, 'AZA-9');
  assert.deepEqual(calls.at(-1).values, ['NEW', 20]);
  await assert.rejects(() => orders.listAdminOrders({ status: 'not-a-status' }), /Invalid order status/);

  const detail = await orders.getAdminOrder(9);
  assert.equal(detail.order.id, 9);
  assert.equal(detail.items[0].name_snapshot, 'تفاح');
  assert.equal(detail.events[0].status, 'NEW');
  assert.equal(await orders.getAdminOrder('bad-id'), null);

  const users = createUsersRepository(database);
  const customers = await users.listCustomers({ query: 'Amina', limit: 15 });
  assert.equal(customers[0].id, 7);
  assert.deepEqual(calls.at(-1).values, ['Amina', '%Amina%', 15]);

  const inventory = createInventoryRepository(database);
  const movements = await inventory.listMovements({ productId: 3, limit: 25 });
  assert.equal(movements[0].product_id, 3);
  assert.deepEqual(calls.at(-1).values, [3, 25]);
  await assert.rejects(() => inventory.listMovements({ productId: 'bad' }), /Invalid product id/);

  console.log('PASS PostgreSQL admin order, customer, and stock read repository tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
