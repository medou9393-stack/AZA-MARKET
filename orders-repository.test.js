'use strict';

const assert = require('node:assert/strict');
const { createOrdersRepository } = require('./orders.repository');
const { verifyOrderToken } = require('./qr');

function fakeDatabase(initialProducts, storeSettings = null) {
  const products = structuredClone(initialProducts);
  const state = { orders: [], items: [], events: [], movements: [], audit: [], storeSettings };
  let nextId = 1;
  let rollbackCount = 0;
  return {
    state, products,
    get rollbackCount() { return rollbackCount; },
    async one() { return null; },
    async many() { return []; },
    async transaction(work) {
      const snapshot = { state: structuredClone(state), products: structuredClone(products) };
      const tx = {
        async many(sql, values) {
          if (sql.includes('aza_app.order_items')) {
            return state.items.filter(item => item.order_id === Number(values[0]))
              .map(item => ({ product_id: item.product_id, name_snapshot: item.name_snapshot, quantity_ordered: item.quantity_ordered, quantity_actual: item.quantity_actual ?? item.quantity_ordered }));
          }
          assert.match(sql, /FOR UPDATE/);
          assert.match(sql, /ORDER BY id/);
          return values[0].map(id => products.find(p => p.id === Number(id))).filter(Boolean);
        },
        async one(sql, values) {
          if (sql.includes('FROM aza_app.store_settings')) return state.storeSettings;
          if (sql.includes('INSERT INTO aza_app.audit_log')) {
            const [actor_user_id, action, entity_type, entity_id, details, ip_address] = values;
            const row = { id: state.audit.length + 1, actor_user_id, action, entity_type, entity_id, details: JSON.parse(details), ip_address };
            state.audit.push(row);
            return row;
          }
          if (sql.includes('INSERT INTO aza_app.orders')) {
            const [orderNumber,userId,name,phone,address,fulfillment,subtotal,fee,total,notes] = values;
            const row = { id: nextId++, order_number: orderNumber, user_id: userId, customer_name: name,
              phone, address, fulfillment, status: 'NEW', products_subtotal: subtotal,
              delivery_fee: fee, total, quoted_total: total, notes };
            state.orders.push(row);
            return row;
          }
          if (sql.includes('coupon_redemptions')) return null;
          if (sql.includes('SELECT id, order_number, status')) {
            return state.orders.find(order => order.id === Number(values[0]) &&
              (!sql.includes('AND user_id = $2') || order.user_id === Number(values[1]))) || null;
          }
          throw new Error('Unexpected one query: ' + sql);
        },
        async query(sql, values) {
          if (sql.includes('INSERT INTO aza_app.order_items')) {
            state.items.push({ order_id: values[0], product_id: values[1], name_snapshot: values[2],
              unit_snapshot: values[3], price_snapshot: values[4], cost_snapshot: values[5], quantity_ordered: values[6], quantity_actual: values[6] });
          } else if (sql.includes('INSERT INTO aza_app.order_events')) {
            state.events.push(values);
          } else if (sql.includes('INSERT INTO aza_app.stock_movements')) {
            state.movements.push(values);
          } else if (sql.includes('UPDATE aza_app.products SET reserved')) {
            const product = products.find(p => p.id === Number(values[1]));
            product.reserved = Number(values[0]);
          } else if (sql.includes("UPDATE aza_app.orders SET status='CONFIRMED'")) {
            const order = state.orders.find(row => row.id === Number(values[0]));
            order.status = 'CONFIRMED';
            order.qr_token = values[1];
          } else if (sql.includes("UPDATE aza_app.orders SET status='CANCELLED'")) {
            const order = state.orders.find(row => row.id === Number(values[0]));
            order.status = 'CANCELLED';
          } else if (sql.includes('UPDATE aza_app.orders SET status=$1')) {
            const order = state.orders.find(row => row.id === Number(values[1]));
            order.status = values[0];
          } else if (sql.includes('UPDATE aza_app.products SET stock = $1, reserved = $2')) {
            const product = products.find(p => p.id === Number(values[2]));
            product.stock = Number(values[0]);
            product.reserved = Number(values[1]);
          }
          return { rowCount: 1 };
        }
      };
      try { return await work(tx); }
      catch (error) {
        for (const key of Object.keys(state)) state[key] = snapshot.state[key];
        products.splice(0, products.length, ...snapshot.products);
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

  const configuredDb = fakeDatabase([
    { id: 1, name_ar: 'تفاح', unit: 'kg', selling_price: '12.50', purchase_price: '8.00', stock: '20', reserved: '0', active: true }
  ], { delivery_fee_per_600: '7', free_delivery_threshold: '30', delivery_enabled: true, pickup_enabled: true });
  const configuredOrders = createOrdersRepository(configuredDb);
  const freeDeliveryOrder = await configuredOrders.createOrder({
    orderNumber: 'AZA-SETTINGS-FREE', customerName: 'Test', phone: '0600000000',
    fulfillment: 'delivery', address: 'Marrakech', items: [{ productId: 1, quantity: 3 }]
  });
  assert.equal(freeDeliveryOrder.delivery_fee, 0, 'free delivery threshold is applied from central settings');
  configuredDb.state.storeSettings.delivery_enabled = false;
  await assert.rejects(configuredOrders.createOrder({
    orderNumber: 'AZA-SETTINGS-DISABLED', customerName: 'Test', phone: '0600000000',
    fulfillment: 'delivery', address: 'Marrakech', items: [{ productId: 1, quantity: 1 }]
  }), error => error.status === 409, 'disabled delivery cannot be selected');
  assert.equal(db.state.items.length, 2, 'duplicate product lines are combined');
  assert.equal(db.state.events.length, 1);
  assert.equal(db.state.audit.filter(row => row.entity_type === 'order').length, 1);
  assert.equal(db.state.audit[0].action, 'order.created');
  assert.equal(db.state.items[0].quantity_ordered, 1.5);
  const confirmed = await repo.confirmOrder(order.id, 'مدير');
  assert.equal(confirmed.status, 'CONFIRMED');
  assert.equal(verifyOrderToken(confirmed.qr_token)?.orderId, order.id, 'confirmation issues a signed QR token for the order');
  assert.equal(db.state.orders[0].qr_token, confirmed.qr_token, 'the QR token is persisted with the confirmed order');
  assert.equal(db.products[0].reserved, 3.5);
  assert.equal(db.products[1].reserved, 2);
  assert.equal(db.state.movements.length, 2);
  assert.equal(db.state.events.length, 2);
  assert.equal(db.state.audit.at(-1).action, 'order.confirmed');
  assert.equal(db.state.orders[0].status, 'CONFIRMED', 'confirmation updates the stored order state');
  await assert.rejects(repo.confirmOrder(order.id), error => error.status === 409);
  const cancelled = await repo.cancelOrder(order.id, 'مدير', 'طلب الزبون');
  assert.equal(cancelled.status, 'CANCELLED');
  assert.equal(cancelled.releasedReservation, true);
  assert.equal(db.products[0].reserved, 2);
  assert.equal(db.products[1].reserved, 0);
  assert.equal(db.state.movements.length, 4, 'reservation and release movements are audited');
  assert.equal(db.state.audit.at(-1).action, 'order.cancelled');
  await assert.rejects(repo.cancelOrder(order.id), error => error.status === 409);
  const nextOrder = await repo.createOrder({ orderNumber: 'AZA-TEST-LIFE', customerName: 'Test', phone: '0600000000', fulfillment: 'pickup', items: [{ productId: 1, quantity: 1 }] });
  await repo.confirmOrder(nextOrder.id);
  assert.equal((await repo.advanceOrder(nextOrder.id)).status, 'PREPARING');
  assert.equal((await repo.advanceOrder(nextOrder.id)).status, 'READY_FOR_PICKUP');
  assert.equal((await repo.advanceOrder(nextOrder.id)).status, 'DELIVERED');
  assert.equal(db.products[0].stock, 19);
  assert.equal(db.products[0].reserved, 2);
  assert.deepEqual(db.state.audit.slice(-4).map(row => row.action), [
    'order.confirmed', 'order.status_changed', 'order.status_changed', 'order.status_changed'
  ]);
  await assert.rejects(repo.advanceOrder(nextOrder.id), error => error.status === 409);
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
  await assert.rejects(repo.createOrder({
    orderNumber: 'AZA-TEST-TINY', customerName: 'Test', phone: '0600000000',
    fulfillment: 'pickup', items: [{ productId: 1, quantity: 0.0001 }]
  }), error => error.status === 400);
  await assert.rejects(repo.createOrder({
    orderNumber: 'AZA-TEST-COMBINED', customerName: 'Test', phone: '0600000000',
    fulfillment: 'pickup', items: [{ productId: 1, quantity: 600 }, { productId: 1, quantity: 400 }]
  }), error => error.status === 400);
  const customerOrder = await repo.createOrder({
    orderNumber: 'AZA-CUSTOMER-CANCEL', userId: 7, customerName: 'Test', phone: '0600000000',
    fulfillment: 'pickup', items: [{ productId: 1, quantity: 1 }]
  });
  await assert.rejects(repo.cancelCustomerOrder(customerOrder.id, 8), error => error.status === 404,
    'another customer cannot cancel this order');
  assert.equal(db.state.orders.find(row => row.id === customerOrder.id).status, 'NEW');
  const customerCancelled = await repo.cancelCustomerOrder(customerOrder.id, 7);
  assert.equal(customerCancelled.status, 'CANCELLED');
  assert.equal(customerCancelled.releasedReservation, false);

  db.products[0].selling_price = 'not-a-number';
  await assert.rejects(repo.createOrder({
    orderNumber: 'AZA-TEST-PRICE', customerName: 'Test', phone: '0600000000',
    fulfillment: 'pickup', items: [{ productId: 1, quantity: 1 }]
  }), error => error.status === 409);
  db.products[0].selling_price = '12.50';
  assert.equal(db.rollbackCount, 7, 'invalid inputs, stock failures, and ownership failures roll back their transactions');
  assert.equal(db.state.orders.length, 3, 'invalid quantities and catalog pricing leave no partial records');
  console.log('PASS PostgreSQL orders repository tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
