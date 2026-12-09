'use strict';

const assert = require('node:assert/strict');
const { createOrdersRepository } = require('./orders.repository');

function fakeDatabase(products) {
  const state = { orders: [], items: [], events: [] };
  let nextId = 1;
  let rollbackCount = 0;
  return {
    state,
    get rollbackCount() { return rollbackCount; },
    async transaction(work) {
      const snapshot = structuredClone(state);
      const tx = {
        async many(sql, values) {
          assert.match(sql, /FOR UPDATE/);
          assert.match(sql, /ORDER BY id/);
          return values[0].map(id => products.find(p => p.id === id)).filter(Boolean);
        },
        async one(sql, values) {
          assert.match(sql, /INSERT INTO aza_app\.orders/);
          const [orderNumber,userId,name,phone,address,fulfillment,subtotal,fee,total,,notes] = values;
          const row = { id: nextId++, order_number: orderNumber, user_id: userId, customer_name: name,
            phone, address, fulfillment, status: 'NEW', products_subtotal: subtotal,
            delivery_fee: fee, total, quoted_total: total, notes };
          state.orders.push(row);
          return row;
        },
        async query(sql, values) {
          if (sql.includes('INSERT INTO aza_app.order_items')) state.items.push(values);
          if (sql.includes('INSERT INTO aza_app.order_events')) state.events.push(values);
          return { rowCount: 1 };
        }
      };
      try { return await work(tx); }
      catch (error) {
        state.orders = snapshot.orders;
        state.items = snapshot.items;
        state.events = snapshot.events;
        rollbackCount++;
        throw error;
      }
    }
  };
}

async function main() {
  assert.throws(() => createOrdersRepository({}), /transactional/);
  const db = fakeDatabase([
    { id: 1, name_ar: 'تفاح', unit: 'kg', selling_price: '12.50', purchase_price: '8.00', stock: '20', reserved: '2', active: true },
    { id: 2, name_ar: 'حليب', unit: 'piece', selling_price: '7', purchase_price: '5', stock: '10', reserved: '0', active: true }
  ]);
  const repo = createOrdersRepository(db);
  const order = await repo.createOrder({
    orderNumber: 'AZA-TEST-1', customerName: 'Test', phone: '0600000000',
    fulfillment: 'delivery', address: 'Casablanca', items: [
      { productId: 1, quantity: 1 }, { productId: 1, quantity: 0.5 }, { productId: 2, quantity: 2 }
    ]
  });
  assert.equal(order.subtotal, 32.75);
  assert.equal(order.delivery_fee, 10);
  assert.equal(order.total, 42.75);
  assert.equal(db.state.orders.length, 1);
  assert.equal(db.state.items.length, 2, 'duplicate product lines are combined');
  assert.equal(db.state.events.length, 1);
  assert.equal(db.state.items[0][6], 1.5);
  await assert.rejects(repo.createOrder({
    orderNumber: 'AZA-TEST-2', customerName: 'Test', phone: '0600000000',
    fulfillment: 'delivery', address: '', items: [{ productId: 1, quantity: 1 }]
  }), error => error.status === 400);
  await assert.rejects(repo.createOrder({
    orderNumber: 'AZA-TEST-3', customerName: 'Test', phone: '0600000000',
    fulfillment: 'pickup', items: [{ productId: 999, quantity: 1 }]
  }), error => error.status === 404);
  await assert.rejects(repo.createOrder({
    orderNumber: 'AZA-TEST-4', customerName: 'Test', phone: '0600000000',
    fulfillment: 'pickup', items: [{ productId: 1, quantity: 999 }]
  }), error => error.status === 409);
  assert.equal(db.rollbackCount, 3);
  assert.equal(db.state.orders.length, 1, 'failed orders leave no partial records');
  console.log('PASS PostgreSQL orders repository tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
