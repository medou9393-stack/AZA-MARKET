'use strict';

const assert = require('node:assert/strict');
const { createSalesRepository } = require('./sales.repository');
const { createCustomerPaymentsRepository } = require('./customer-payments.repository');

function fakeDatabase() {
  const state = {
    users: [{ id: 7, role: 'customer', active: true, balance: 0 }],
    products: [{ id: 1, name_ar: 'تفاح', unit: 'kg', stock: 10, reserved: 2, selling_price: 12, purchase_price: 7, active: true }],
    sales: [], saleItems: [], returns: [], movements: [], audit: [], payments: []
  };
  let nextSale = 1, nextItem = 1, nextReturn = 1, nextPayment = 1, nextAudit = 1, rollbacks = 0;
  const executor = {
    async one(sql, values = []) {
      if (sql.includes('FROM aza_app.users') && sql.includes('balance')) return state.users.find(u => u.id === Number(values[0]) && u.role === 'customer') || null;
      if (sql.includes('FROM aza_app.sales WHERE id=$1') || sql.includes('FROM aza_app.sales s LEFT JOIN aza_app.users')) return state.sales.find(s => s.id === Number(values[0])) || null;
      throw new Error('Unexpected database.one: ' + sql);
    },
    async many(sql, values = []) {
      if (sql.includes('FROM aza_app.sale_items WHERE sale_id=$1')) return state.saleItems.filter(i => i.sale_id === Number(values[0]));
      if (sql.includes('FROM aza_app.sale_returns WHERE sale_id=$1')) return state.returns.filter(i => i.sale_id === Number(values[0]));
      if (sql.includes('FROM aza_app.sales WHERE')) return state.sales.slice(0, values[3] || 100);
      if (sql.includes('FROM aza_app.customer_payments')) return state.payments.filter(p => p.customer_id === Number(values[0]));
      throw new Error('Unexpected database.many: ' + sql);
    },
    async transaction(work) {
      const snapshot = structuredClone(state);
      const tx = {
        async one(sql, values = []) {
          if (sql.startsWith('SELECT id FROM aza_app.cash_sessions')) return { id: Number(values[0]) };
          if (sql.startsWith('SELECT id,receipt_number,total,change_amount,idempotency_payload_hash FROM aza_app.sales WHERE idempotency_key=$1')) return state.sales.find(s => s.idempotency_key === values[0]) || null;
          if (sql.startsWith('SELECT id FROM aza_app.users')) return state.users.find(u => u.id === Number(values[0]) && u.role === 'customer' && u.active) || null;
          if (sql.startsWith('SELECT id,balance FROM aza_app.users')) return state.users.find(u => u.id === Number(values[0]) && u.role === 'customer' && u.active) || null;
          if (sql.startsWith('INSERT INTO aza_app.sales')) {
            const [receipt_number, customer_id, subtotal, discount, total, paid, change_amount, cost_total, gross_profit, payment_method, idempotency_key, idempotency_payload_hash] = values;
            const row = { id: nextSale++, receipt_number, customer_id, subtotal, discount, total, paid, change_amount, cost_total, gross_profit, payment_method, idempotency_key, idempotency_payload_hash, status: 'completed' };
            state.sales.push(row); return row;
          }
          if (sql.startsWith('INSERT INTO aza_app.audit_log')) {
            const [actor_user_id, action, entity_type, entity_id, details, ip_address] = values;
            const row = { id: nextAudit++, actor_user_id, action, entity_type, entity_id, details: JSON.parse(details), ip_address };
            state.audit.push(row); return row;
          }
          if (sql.startsWith('SELECT id,product_id,quantity,unit_price,unit_cost FROM aza_app.sale_items')) return state.saleItems.find(i => i.sale_id === Number(values[0]) && i.product_id === Number(values[1])) || null;
          if (sql.startsWith('SELECT COALESCE(SUM(quantity)')) { const rows = state.returns.filter(r => r.sale_id === Number(values[0]) && r.product_id === Number(values[1])); return { quantity: rows.reduce((s,r) => s+r.quantity,0), amount: rows.reduce((s,r) => s+r.amount,0) }; }
          if (sql.startsWith('INSERT INTO aza_app.sale_returns')) {
            const [sale_id, product_id, quantity, amount, cost_amount, restock, refund_method, reason] = values;
            const row = { id: nextReturn++, sale_id, product_id, quantity, amount, cost_amount, restock, refund_method, reason };
            state.returns.push(row); return row;
          }
          if (sql.startsWith('SELECT id,stock,reserved FROM aza_app.products')) return state.products.find(p => p.id === Number(values[0])) || null;
          if (sql.startsWith('SELECT COALESCE(SUM(amount)')) return { amount: state.returns.filter(r => r.sale_id === Number(values[0])).reduce((s,r) => s+r.amount,0) };
          if (sql.startsWith('SELECT COUNT(*) FILTER')) {
            const items = state.saleItems.filter(i => i.sale_id === Number(values[0]));
            const remaining = items.filter(i => state.returns.filter(r => r.sale_id === i.sale_id && r.product_id === i.product_id).reduce((sum, r) => sum + r.quantity, 0) < i.quantity).length;
            return { items_remaining: remaining };
          }
          if (sql.startsWith('SELECT id,receipt_number,subtotal,discount,delivery_fee,total,status FROM aza_app.sales')) return state.sales.find(s => s.id === Number(values[0])) || null;
          if (sql.startsWith('INSERT INTO aza_app.customer_payments')) {
            const [customer_id, amount, method, note] = values;
            const row = { id: nextPayment++, customer_id, amount, method, note };
            state.payments.push(row); return row;
          }
          throw new Error('Unexpected tx.one: ' + sql);
        },
        async many(sql, values = []) {
          if (sql.includes('FROM aza_app.products')) return values[0].map(id => state.products.find(p => p.id === Number(id))).filter(Boolean);
          throw new Error('Unexpected tx.many: ' + sql);
        },
        async query(sql, values = []) {
          if (sql.startsWith('SELECT pg_advisory_xact_lock')) {
            // The in-memory fake executes requests serially; PostgreSQL takes
            // the real transaction-scoped advisory lock for this key.
          } else if (sql.startsWith('INSERT INTO aza_app.sale_items')) {
            const [sale_id, product_id, name_snapshot, unit_snapshot, quantity, unit_price, unit_cost, line_total, line_cost] = values;
            state.saleItems.push({ id: nextItem++, sale_id, product_id, name_snapshot, unit_snapshot, quantity, unit_price, unit_cost, line_total, line_cost });
          } else if (sql.startsWith('UPDATE aza_app.products SET stock=')) {
            const p = state.products.find(x => x.id === Number(values[1])); p.stock = values[0];
          } else if (sql.startsWith('INSERT INTO aza_app.stock_movements')) {
            state.movements.push({ values });
          } else if (sql.startsWith('UPDATE aza_app.sales SET status=')) {
            state.sales.find(s => s.id === Number(values[1])).status = values[0];
          } else if (sql.startsWith('UPDATE aza_app.users SET balance=')) {
            state.users.find(u => u.id === Number(values[1])).balance = values[0];
          } else throw new Error('Unexpected tx.query: ' + sql);
          return { rowCount: 1 };
        }
      };
      try { return await work(tx); }
      catch (error) { Object.assign(state, snapshot); rollbacks++; throw error; }
    }
  };
  return { one: executor.one, many: executor.many, transaction: executor.transaction, state, get rollbacks() { return rollbacks; } };
}

async function main() {
  const db = fakeDatabase();
  const sales = createSalesRepository(db);
  const accounts = createCustomerPaymentsRepository(db);
  await assert.rejects(sales.createSale({ receiptNumber: 'REC-NO-SHIFT', items: [{ productId: 1, quantity: 1 }], paid: 12 }), error => error.status === 409);
  assert.throws(() => createSalesRepository({}), /transactional/);
  assert.throws(() => createCustomerPaymentsRepository({}), /transactional/);

  const sale = await sales.createSale({ cashSessionId: 9,
    receiptNumber: 'REC-TEST-001', customerId: 7, items: [
      { productId: 1, quantity: 1 }, { productId: 1, quantity: 1 }
    ], discount: 2, paid: 30, actorUserId: 9
  });
  assert.equal(sale.subtotal, 24);
  assert.equal(sale.total, 22);
  assert.equal(sale.change_amount, 8);
  assert.equal(sale.items.length, 1, 'duplicate product lines are combined');
  assert.equal(sale.cost_total, 14, 'sale cost is calculated using the purchase cost at the time of sale');
  assert.equal(db.state.saleItems[0].unit_cost, 7, 'persisted sale item preserves its historical unit cost');
  assert.equal(db.state.saleItems[0].line_cost, 14, 'persisted sale item preserves its historical total cost');
  assert.equal(db.state.products[0].stock, 8);
  assert.equal(db.state.movements.length, 1);
  assert.equal(db.state.audit.at(-1).action, 'sale.created');
  await assert.rejects(sales.returnSale(sale.id, 1, 1, { refundMethod: 'cash' }), error => error.status === 409);

  const retryKey = '33333333-3333-4333-8333-333333333333';
  const retryableSale = await sales.createSale({ cashSessionId: 9,
    receiptNumber: 'REC-IDEMPOTENT-001', items: [{ productId: 1, quantity: 1 }],
    paid: 12, actorUserId: 9, idempotencyKey: retryKey
  });
  const repeatedSale = await sales.createSale({ cashSessionId: 9,
    receiptNumber: 'REC-IDEMPOTENT-RETRY', items: [{ productId: 1, quantity: 1 }],
    paid: 12, actorUserId: 9, idempotencyKey: retryKey
  });
  assert.equal(repeatedSale.id, retryableSale.id, 'repeated POS request returns the original PostgreSQL sale');
  assert.equal(repeatedSale.replayed, true);
  assert.equal(db.state.products[0].stock, 7, 'a repeated POS request does not deduct stock twice');
  await assert.rejects(sales.createSale({ cashSessionId: 9,
    receiptNumber: 'REC-IDEMPOTENT-MISMATCH', items: [{ productId: 1, quantity: 2 }],
    paid: 24, actorUserId: 9, idempotencyKey: retryKey
  }), error => error.status === 409);
  assert.equal(db.state.sales.length, 2, 'a reused key with a different payload does not create a sale');
  assert.equal(db.state.products[0].stock, 7, 'a mismatched retry does not change stock');

  const stockBeforeInvalidCases = db.state.products[0].stock;
  const salesBeforeInvalidCases = db.state.sales.length;
  await assert.rejects(sales.createSale({ cashSessionId: 9,
    receiptNumber: 'REC-TINY', items: [{ productId: 1, quantity: 0.0001 }], paid: 1
  }), error => error.status === 400);
  db.state.sales[0].delivery_fee = 10;
  db.state.sales[0].total = 32;
  await assert.rejects(sales.createSale({ cashSessionId: 9, receiptNumber: 'REC-OVER', items: [{ productId: 1, quantity: 7 }], paid: 100 }), e => e.status === 409);
  assert.equal(db.state.products[0].stock, stockBeforeInvalidCases, 'failed sale does not change stock');
  await assert.rejects(sales.createSale({ cashSessionId: 9, receiptNumber: 'REC-BAD-METHOD', items: [{ productId: 1, quantity: 1 }], paid: 20, paymentMethod: 'crypto' }), e => e.status === 400);
  assert.equal(db.state.sales.length, salesBeforeInvalidCases, 'invalid sale payment methods do not create sales');

  db.state.products[0].purchase_price = 99;
  const firstReturn = await sales.returnSale(sale.id, 1, 1, { cashSessionId: 9, reason: 'تجربة', restock: true, refundMethod: 'cash', actorUserId: 9 });
  assert.equal(firstReturn.cost_amount, 7, 'a later purchase-cost change does not rewrite the original sale return cost');
  assert.equal(firstReturn.refund_method, 'cash', 'the actual cash refund method is persisted');
  await assert.rejects(sales.returnSale(sale.id, 1, 0.1, { cashSessionId: 9, refundMethod: 'crypto' }), e => e.status === 400);
  assert.equal(db.state.returns.length, 1, 'invalid refund methods do not create return records');
  assert.equal(firstReturn.amount, 11, 'item refund applies the product discount but excludes the delivery fee');
  assert.equal(firstReturn.status, 'partial_return');
  assert.equal(db.state.products[0].stock, 8);
  await assert.rejects(sales.returnSale(sale.id, 1, 2, { cashSessionId: 9 }), e => e.status === 409);
  const finalReturn = await sales.returnSale(sale.id, 1, 1, { cashSessionId: 9, restock: false, refund_method: 'card' });
  assert.equal(finalReturn.refund_method, 'card', 'snake-case refund method is accepted');
  assert.equal(finalReturn.status, 'returned', 'all sold quantities returned means returned even when delivery fee is not refunded');
  assert.equal(finalReturn.status, 'returned');
  assert.equal(db.state.products[0].stock, 8, 'non-restocked returns do not increase inventory');
  assert.equal(db.state.audit.filter(x => x.action === 'sale.returned').length, 2);
  assert.equal((await sales.getSale(sale.id)).returns.length, 2);

  db.state.products[0].selling_price = 1;
  const roundingSale = await sales.createSale({ cashSessionId: 9, receiptNumber: 'REC-ROUNDING-REFUND', items: [{ productId: 1, quantity: 1 }], discount: 0.5, paid: 0.5 });
  await assert.rejects(
    sales.returnSale(roundingSale.id, 1, 0.0001, { cashSessionId: 9, restock: false }),
    error => error.status === 400
  );
  let roundingRefundTotal = 0;
  for (let i = 0; i < 100; i++) {
    const partial = await sales.returnSale(roundingSale.id, 1, 0.01, { cashSessionId: 9, restock: false, refundMethod: 'cash' });
    roundingRefundTotal += partial.amount;
  }
  assert.equal(Math.round((roundingRefundTotal + Number.EPSILON) * 100) / 100, 0.5, 'many small partial returns must refund exactly the discounted line total, not over-refund due to per-return rounding');

  const charge = await accounts.recordCharge(7, { amount: 100, actorUserId: 9 });
  assert.equal(charge.balance, 100);
  const payment = await accounts.recordPayment(7, { amount: 35, method: 'cash', note: 'تسديد', actorUserId: 9, cashSessionId: 9 });
  assert.equal(payment.balance, 65);
  assert.equal((await accounts.getBalance(7)).balance, 65);
  assert.equal((await accounts.listPayments(7)).length, 1);
  assert.equal(db.state.audit.filter(x => x.action === 'customer.charged').length, 1);
  assert.equal(db.state.audit.filter(x => x.action === 'customer.payment_recorded').length, 1);
  await assert.rejects(accounts.recordPayment(999, { amount: 5, cashSessionId: 9 }), e => e.status === 404);
  await assert.rejects(accounts.recordCharge(7, { amount: -1 }), e => e.status === 400);
  assert.equal(db.rollbacks, 6, 'invalid requests and missing cash shifts roll back their transactions');
  console.log('PASS PostgreSQL sales and customer payments repository tests');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
