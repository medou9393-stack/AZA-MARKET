'use strict';

const assert = require('node:assert/strict');
const { createSuppliersRepository } = require('./suppliers.repository');
const { createPurchasesRepository } = require('./purchases.repository');

function fakeDatabase() {
  const state = {
    suppliers: [{ id: 1, name: 'مورد تجريبي', phone: '', address: '', balance: 0, notes: '', active: true }],
    products: [
      { id: 1, name_ar: 'تفاح', stock: 10, reserved: 2, purchase_price: 8, active: true },
      { id: 2, name_ar: 'حليب', stock: 4, reserved: 0, purchase_price: 5, active: true }
    ],
    purchases: [], items: [], movements: [], payments: [], auditLogs: []
  };
  let nextPurchase = 1;
  let nextItem = 1;
  let nextPayment = 1;
  let nextAudit = 1;
  let rollbacks = 0;
  return {
    state,
    get rollbacks() { return rollbacks; },
    async one(sql, values = []) {
      if (sql.startsWith('INSERT INTO aza_app.suppliers')) {
        const row = { id: state.suppliers.length + 1, name: values[0], phone: values[1], address: values[2], notes: values[3], balance: 0, active: true };
        state.suppliers.push(row); return row;
      }
      if (sql.includes('FROM aza_app.suppliers WHERE id=$1')) return state.suppliers.find(s => s.id === Number(values[0])) || null;
      if (sql.startsWith('UPDATE aza_app.suppliers SET name=')) {
        const s = state.suppliers.find(x => x.id === Number(values[5]));
        if (!s) return null;
        [s.name,s.phone,s.address,s.notes,s.active] = values.slice(0,5); return s;
      }
      throw new Error('Unexpected database.one: ' + sql);
    },
    async many(sql, values = []) {
      if (sql.includes('FROM aza_app.products')) return values[0].map(id => state.products.find(p => p.id === Number(id))).filter(Boolean);
      if (sql.includes('FROM aza_app.suppliers WHERE')) return state.suppliers.filter(s => values[0] === true || s.active === true).slice(0, values[1]);
      if (sql.includes('FROM aza_app.supplier_payments')) return state.payments.filter(p => p.supplier_id === Number(values[0])).slice(0, values[1]);
      if (sql.includes('FROM aza_app.purchases p JOIN')) return state.purchases.filter(p => values[0] == null || p.supplier_id === values[0]).filter(p => values[1] == null || p.status === values[1]);
      throw new Error('Unexpected database.many: ' + sql);
    },
    async transaction(work) {
      const snapshot = structuredClone(state);
      const tx = {
        async one(sql, values = []) {
          if (sql.startsWith('INSERT INTO aza_app.audit_log')) {
            const [actor_user_id, action, entity_type, entity_id, details, ip_address] = values;
            const row = { id: nextAudit++, actor_user_id, action, entity_type, entity_id, details: JSON.parse(details), ip_address };
            state.auditLogs.push(row); return row;
          }
          if (sql.startsWith('INSERT INTO aza_app.suppliers')) {
            const row = { id: state.suppliers.length + 1, name: values[0], phone: values[1], address: values[2], notes: values[3], balance: 0, active: true };
            state.suppliers.push(row); return row;
          }
          if (sql.startsWith('UPDATE aza_app.suppliers SET name=')) {
            const s = state.suppliers.find(x => x.id === Number(values[5]));
            if (!s) return null;
            [s.name,s.phone,s.address,s.notes,s.active] = values.slice(0,5); return s;
          }
          if (sql.startsWith('SELECT id FROM aza_app.cash_sessions')) return { id: Number(values[0]) };
          if (sql.includes('FROM aza_app.suppliers') && sql.includes('FOR UPDATE')) return state.suppliers.find(s => s.id === Number(values[0])) || null;
          if (sql.includes('FROM aza_app.purchases WHERE id=$1 FOR UPDATE')) return state.purchases.find(p => p.id === Number(values[0])) || null;
          if (sql.startsWith('UPDATE aza_app.purchases SET supplier_id=')) {
            const row = state.purchases.find(p => p.id === Number(values[4]));
            if (!row) return null;
            [row.supplier_id,row.reference,row.total,row.notes] = values.slice(0,4); return row;
          }
          if (sql.startsWith('INSERT INTO aza_app.purchases')) {
            if (state.purchases.some(p => p.reference === values[1])) throw Object.assign(new Error('duplicate reference'), { code: '23505' });
            const row = { id: nextPurchase++, supplier_id: values[0], reference: values[1], total: values[2], paid: values[3], status: values[4], notes: values[5] };
            state.purchases.push(row); return row;
          }
          if (sql.startsWith('INSERT INTO aza_app.supplier_payments')) {
            const row = { id: nextPayment++, supplier_id: values[0], amount: values[1], method: values[2], note: values[3] };
            state.payments.push(row); return row;
          }
          throw new Error('Unexpected tx.one: ' + sql);
        },
        async many(sql, values = []) {
          if (sql.includes('FROM aza_app.products')) return values[0].map(id => state.products.find(p => p.id === Number(id))).filter(Boolean);
          if (sql.includes('FROM aza_app.purchase_items')) return state.items.filter(item => item.purchase_id === Number(values[0]));
          throw new Error('Unexpected tx.many: ' + sql);
        },
        async query(sql, values = []) {
          if (sql.startsWith('DELETE FROM aza_app.purchase_items')) {
            state.items = state.items.filter(item => item.purchase_id !== Number(values[0]));
          } else if (sql.startsWith('INSERT INTO aza_app.purchase_items')) {
            state.items.push({ id: nextItem++, purchase_id: values[0], product_id: values[1], quantity: values[2], unit_cost: values[3], total: values[4] });
          } else if (sql.startsWith('UPDATE aza_app.products SET stock=')) {
            const p = state.products.find(x => x.id === Number(values[2]));
            p.stock = values[0]; p.purchase_price = values[1];
          } else if (sql.startsWith('INSERT INTO aza_app.supplier_payments')) {
            state.payments.push({ id: nextPayment++, supplier_id: values[0], amount: values[1], method: values[2], note: values[3] });
          } else if (sql.startsWith('INSERT INTO aza_app.stock_movements')) {
            state.movements.push({ type: 'purchase', values });
          } else if (sql.startsWith('UPDATE aza_app.suppliers SET balance=')) {
            state.suppliers.find(s => s.id === Number(values[1])).balance = values[0];
          } else if (sql.startsWith("UPDATE aza_app.purchases SET status='received'")) {
            state.purchases.find(p => p.id === Number(values[0])).status = 'received';
          }
          return { rowCount: 1 };
        }
      };
      try { return await work(tx); }
      catch (error) { Object.assign(state, snapshot); rollbacks++; throw error; }
    }
  };
}

async function main() {
  const db = fakeDatabase();
  const suppliers = createSuppliersRepository(db);
  const purchases = createPurchasesRepository(db);
  assert.throws(() => createSuppliersRepository({}), /transactional/);
  assert.throws(() => createPurchasesRepository({}), /transactional/);

  const createdSupplier = await suppliers.createSupplier({ name: 'مورد ثاني', phone: '0600' });
  assert.equal(createdSupplier.name, 'مورد ثاني');
  assert.equal(db.state.auditLogs.at(-1).action, 'supplier.created');
  assert.equal(db.state.auditLogs.at(-1).entity_id, String(createdSupplier.id));
  const updatedSupplier = await suppliers.updateSupplier(createdSupplier.id, { name: 'مورد معدل', active: false, actorUserId: 7 });
  assert.equal(updatedSupplier.active, false);
  assert.equal(db.state.auditLogs.at(-1).action, 'supplier.updated');
  assert.equal(db.state.auditLogs.at(-1).actor_user_id, 7);
  assert.equal(await suppliers.updateSupplier(999, { name: 'غير موجود' }), null);
  assert.equal(db.state.auditLogs.filter(row => row.action === 'supplier.updated').length, 1);
  assert.equal((await suppliers.getSupplier(1)).name, 'مورد تجريبي');
  assert.equal((await suppliers.listSuppliers()).length, 1, 'inactive suppliers are hidden by default');
  assert.equal((await suppliers.listSuppliers({ includeInactive: true })).length, 2);

  const received = await purchases.createPurchase({
    supplierId: 1, reference: 'PUR-001', status: 'received', paid: 5, cashSessionId: 9,
    items: [{ productId: 1, quantity: 2, unitCost: 7 }, { productId: 1, quantity: 1, unitCost: 7 }, { productId: 2, quantity: 2, unitCost: 4 }]
  });
  assert.equal(received.total, 29);
  assert.equal(received.items.length, 2, 'duplicate product lines are combined');
  assert.equal(db.state.products[0].stock, 13);
  assert.equal(db.state.products[1].stock, 6);
  assert.equal(db.state.products[0].purchase_price, 7.77, 'new receipts use weighted average cost instead of replacing historical inventory cost');
  assert.equal(db.state.products[1].purchase_price, 4.67, 'weighted average cost is calculated independently per product');
  assert.equal(db.state.products[0].reserved, 2, 'receiving stock does not change reservations');
  assert.equal(db.state.movements.length, 2);
  assert.equal(db.state.movements[0].type, 'purchase');
  assert.equal(db.state.suppliers[0].balance, 24, 'unpaid purchase balance is added to supplier');
  assert.equal(db.state.payments.length, 1, 'upfront amount is recorded in supplier payment history');
  assert.equal(db.state.payments[0].amount, 5);
  const receivedAudit = db.state.auditLogs.find(row => row.action === 'purchase.received');
  assert.equal(receivedAudit.entity_id, String(received.id));

  const draft = await purchases.createPurchase({
    supplierId: 1, reference: 'PUR-DRAFT', status: 'draft',
    items: [{ productId: 2, quantity: 5, unitCost: 4 }]
  });
  assert.equal(draft.stockReceived, false);
  assert.equal(db.state.products[1].stock, 6, 'draft purchase does not change stock');
  assert.equal(db.state.movements.length, 2, 'draft purchase creates no stock movement');
  const updatedDraft = await purchases.updateDraft(draft.id, { supplierId: 1, reference: 'PUR-DRAFT-EDIT', notes: 'مراجعة', items: [{ productId: 2, quantity: 6, unitCost: 3.5 }], actorUserId: 5 });
  assert.equal(updatedDraft.total, 21);
  assert.equal(updatedDraft.items[0].quantity, 6);
  assert.equal(db.state.products[1].stock, 6, 'editing a draft never changes stock');
  assert.equal(db.state.auditLogs.at(-1).action, 'purchase.draft_updated');
  assert.equal(db.state.auditLogs.at(-1).actor_user_id, 5);
  const receivedDraft = await purchases.receiveDraft(draft.id);
  assert.equal(receivedDraft.status, 'received');
  assert.equal(db.state.products[1].stock, 12, 'receiving the edited draft adds its latest quantity exactly once');
  assert.equal(db.state.movements.length, 3);
  assert.equal(db.state.auditLogs.filter(row => row.action === 'purchase.draft_created').length, 1);
  assert.equal(db.state.auditLogs.filter(row => row.action === 'purchase.received').length, 2);
  await assert.rejects(purchases.receiveDraft(draft.id), error => error.status === 409);
  assert.equal(db.state.products[1].stock, 12, 'a received purchase cannot be received twice');
  await assert.rejects(purchases.updateDraft(draft.id, { supplierId: 1, reference: 'TOO-LATE', items: [{ productId: 2, quantity: 1, unitCost: 1 }] }), error => error.status === 409);

  await assert.rejects(purchases.createPurchase({
    supplierId: 1, reference: 'PUR-BAD', items: [{ productId: 999, quantity: 1, unitCost: 1 }]
  }), error => error.status === 404);
  await assert.rejects(purchases.createPurchase({
    supplierId: 1, reference: 'PUR-OVER', paid: 100, cashSessionId: 9,
    items: [{ productId: 1, quantity: 1, unitCost: 2 }]
  }), error => error.status === 400);
  await assert.rejects(purchases.createPurchase({
    supplierId: 1, reference: 'PUR-TINY',
    items: [{ productId: 1, quantity: 0.0001, unitCost: 2 }]
  }), error => error.status === 400);
  await assert.rejects(purchases.createPurchase({
    supplierId: 1, reference: 'PUR-DUP', items: [{ productId: 1, quantity: 1, unitCost: 2 }, { productId: 1, quantity: 1, unitCost: 3 }]
  }), error => error.status === 400);
  await assert.rejects(purchases.createPurchase({ supplierId: 1, reference: 'PUR-BAD-METHOD', paid: 1, paymentMethod: 'crypto', items: [{ productId: 1, quantity: 1, unitCost: 1 }] }), error => error.status === 400);
  await assert.rejects(suppliers.recordPayment(1, { amount: 1, method: 'crypto' }), error => error.status === 400);
  assert.equal(db.state.payments.length, 1, 'invalid supplier payment methods do not create payment records');
  assert.equal(db.state.products[0].stock, 13, 'failed purchase rolls back inventory');
  assert.equal(db.rollbacks, 4);

  const payment = await suppliers.recordPayment(1, { amount: 10, method: 'cash', note: 'دفعة', actorUserId: 12, cashSessionId: 9 });
  assert.equal(payment.balance, 35);
  assert.equal(db.state.payments.length, 2);
  const paymentAudit = db.state.auditLogs.find(row => row.action === 'supplier.payment_recorded');
  assert.equal(paymentAudit.actor_user_id, 12);
  assert.equal(paymentAudit.entity_id, String(payment.id));
  await assert.rejects(suppliers.recordPayment(1, { amount: 40, cashSessionId: 9 }), error => error.status === 409);
  assert.equal(db.state.suppliers[0].balance, 35, 'excess supplier payment is rejected');
  assert.equal(db.rollbacks, 5);

  await assert.rejects(purchases.createPurchase({
    supplierId: 999, reference: 'PUR-NOSUP', items: [{ productId: 1, quantity: 1, unitCost: 1 }]
  }), error => error.status === 404);

  const secondReceipt = await purchases.createPurchase({
    supplierId: 1, reference: 'PUR-AVERAGE-002',
    items: [{ productId: 1, quantity: 2, unitCost: 10 }]
  });
  assert.equal(secondReceipt.stockReceived, true);
  assert.equal(db.state.products[0].stock, 15, 'a second receipt adds to the existing stock');
  assert.equal(db.state.products[0].purchase_price, 8.07, 'sequential receipts use the latest rounded weighted-average cost');
  assert.equal(db.state.movements.length, 4, 'each received purchase creates exactly one movement per product');
  console.log('PASS PostgreSQL suppliers and purchases repository tests');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
