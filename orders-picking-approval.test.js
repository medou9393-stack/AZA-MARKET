'use strict';

const assert = require('node:assert/strict');
const { createOrdersRepository } = require('./orders.repository');

function fakeDatabase() {
  const state = {
    order: {
      id: 5, order_number: 'AZA-WEIGHT-5', status: 'CONFIRMED', fulfillment: 'delivery',
      total: 110, quoted_total: 110, customer_approval_status: 'not_required', user_id: 7
    },
    items: [{ id: 11, product_id: 1, name_snapshot: 'تفاح', quantity_ordered: 2, quantity_actual: 2, price_snapshot: 50 }],
    products: [{ id: 1, stock: 10, reserved: 2 }],
    movements: [], events: [], notifications: [], audit: []
  };
  const clone = value => structuredClone(value);
  return {
    state,
    async one() { return null; },
    async many() { return []; },
    async transaction(work) {
      const snapshot = clone(state);
      const tx = {
        async one(sql, values = []) {
          if (sql.includes('INSERT INTO aza_app.audit_log')) {
            const row = { action: values[1], entity_id: values[3], details: JSON.parse(values[4]) };
            state.audit.push(row);
            return row;
          }
          if (sql.includes('coupon_redemptions')) return null;
          if (sql.includes('SELECT id, order_number, status, fulfillment')) return clone(state.order);
          if (sql.includes('SELECT id,order_number,status,user_id,total,customer_approval_status')) {
            return Number(values[1]) === state.order.user_id && Number(values[0]) === state.order.id ? clone(state.order) : null;
          }
          throw new Error('Unexpected tx.one: ' + sql);
        },
        async many(sql, values = []) {
          if (sql.includes('FROM aza_app.order_items')) return clone(state.items);
          if (sql.includes('FROM aza_app.products')) {
            const ids = values[0].map(Number);
            return clone(state.products.filter(product => ids.includes(product.id)));
          }
          throw new Error('Unexpected tx.many: ' + sql);
        },
        async query(sql, values = []) {
          if (sql.includes('UPDATE aza_app.products SET reserved=')) {
            const product = state.products.find(row => row.id === Number(values[1]));
            product.reserved = Number(values[0]);
          } else if (sql.includes('INSERT INTO aza_app.stock_movements')) {
            state.movements.push({ type: values[1] || 'release', quantity: values[2] ?? values[1], reference: sql.includes('order_final_price') ? 'final_price' : 'picking' });
          } else if (sql.includes('UPDATE aza_app.order_items SET quantity_actual')) {
            const item = state.items.find(row => row.id === Number(values[3]));
            item.quantity_actual = Number(values[0]);
            item.collected = values[1];
            item.missing_reason = values[2];
          } else if (sql.includes('UPDATE aza_app.orders SET products_subtotal')) {
            Object.assign(state.order, {
              products_subtotal: Number(values[0]), delivery_fee: Number(values[1]), discount_amount: Number(values[2]),
              total: Number(values[3]), customer_approval_status: values[4], status: 'PREPARING', customer_approved_at: null
            });
          } else if (sql.includes("INSERT INTO aza_app.order_events")) {
            state.events.push(values);
          } else if (sql.includes("INSERT INTO aza_app.notifications")) {
            state.notifications.push(values);
          } else if (sql.includes('UPDATE aza_app.orders SET status=$1,customer_approval_status=$2')) {
            Object.assign(state.order, { status: values[0], customer_approval_status: values[1], customer_approved_at: values[2] });
          } else if (sql.includes('UPDATE aza_app.orders SET status=$1')) {
            state.order.status = values[0];
          } else if (sql.includes('UPDATE aza_app.products SET stock = $1, reserved = $2')) {
            const product = state.products.find(row => row.id === Number(values[2]));
            product.stock = Number(values[0]);
            product.reserved = Number(values[1]);
          } else if (sql.includes('UPDATE aza_app.orders SET status=') && sql.includes('CANCELLED')) {
            state.order.status = 'CANCELLED';
          }
          return { rowCount: 1 };
        }
      };
      try { return await work(tx); }
      catch (error) {
        Object.assign(state, snapshot);
        throw error;
      }
    }
  };
}

async function main() {
  const db = fakeDatabase();
  const repo = createOrdersRepository(db);

  const updated = await repo.updatePicking(5, [{ id: 11, actual: 1.5, missing_reason: 'وزن أقل من المتوقع' }], 'المحضّر', 3);
  assert.equal(updated.total, 85);
  assert.equal(updated.customer_approval_status, 'pending');
  assert.equal(db.state.order.status, 'PREPARING');
  assert.equal(db.state.products[0].reserved, 1.5);
  assert.equal(db.state.items[0].quantity_actual, 1.5);
  assert.equal(db.state.movements.length, 1);
  assert.equal(db.state.notifications.length, 1);
  assert.equal(db.state.audit.at(-1).action, 'order.picking_updated');
  await assert.rejects(repo.advanceOrder(5), error => error.status === 409,
    'order cannot proceed while customer approval is pending');

  await assert.rejects(repo.respondToFinalPrice(5, 8, true), error => error.status === 404,
    'another customer cannot approve the order');
  const approved = await repo.respondToFinalPrice(5, 7, true);
  assert.equal(approved.customer_approval_status, 'approved');
  assert.equal(db.state.order.status, 'PREPARING');
  assert.ok(db.state.order.customer_approved_at);
  assert.equal(db.state.audit.at(-1).action, 'order.final_price_approved');
  assert.equal((await repo.advanceOrder(5)).status, 'OUT_FOR_DELIVERY');
  assert.equal((await repo.advanceOrder(5)).status, 'DELIVERED');
  assert.equal(db.state.products[0].stock, 8.5, 'delivery deducts the final weighed quantity');
  assert.equal(db.state.products[0].reserved, 0, 'delivery releases exactly the remaining reservation');
  await assert.rejects(repo.updatePicking(5, [{ id: 11, actual: 2.5, missing_reason: '' }]), error => error.status === 409,
    'picking cannot be edited after customer approval');

  // A separate pending-price case verifies rejection releases the remaining reservation.
  const rejectionDb = fakeDatabase();
  rejectionDb.state.order.status = 'PREPARING';
  rejectionDb.state.order.customer_approval_status = 'pending';
  rejectionDb.state.order.total = 85;
  rejectionDb.state.items[0].quantity_actual = 1.5;
  rejectionDb.state.products[0].reserved = 1.5;
  const rejectionRepo = createOrdersRepository(rejectionDb);
  const rejected = await rejectionRepo.respondToFinalPrice(5, 7, false);
  assert.equal(rejected.status, 'CANCELLED');
  assert.equal(rejectionDb.state.order.customer_approval_status, 'rejected');
  assert.equal(rejectionDb.state.products[0].reserved, 0);
  assert.equal(rejectionDb.state.audit.at(-1).action, 'order.final_price_rejected');

  const invalidMissingReasonDb = fakeDatabase();
  const invalidRepo = createOrdersRepository(invalidMissingReasonDb);
  await assert.rejects(invalidRepo.updatePicking(5, [{ id: 11, actual: 1.5 }]), error => error.status === 400);
  assert.equal(invalidMissingReasonDb.state.products[0].reserved, 2, 'invalid picking leaves reservations unchanged');

  const tooMuchDb = fakeDatabase();
  const tooMuchRepo = createOrdersRepository(tooMuchDb);
  await assert.rejects(tooMuchRepo.updatePicking(5, [{ id: 11, actual: 2.5 }]), error => error.status === 400,
    'actual weight cannot exceed ordered quantity');

  console.log('PASS PostgreSQL picking and final price approval tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
