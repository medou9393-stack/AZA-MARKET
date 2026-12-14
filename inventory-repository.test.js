'use strict';

const assert = require('node:assert/strict');
const { createInventoryRepository } = require('./inventory.repository');

function fakeDatabase(initialRows) {
  const state = new Map(initialRows.map(row => [row.id, { ...row }]));
  const movements = [];
  const auditRows = [];
  let nextAuditId = 1;
  let rollbackCount = 0;
  return {
    state, movements, auditRows,
    async one() { return null; },
    async many(sql) {
      if (sql.includes('LEFT JOIN LATERAL')) return [
        { id: 1, sku: 'A-1', name_ar: 'تفاح', stock: '8.000', reserved: '2.000', movement_stock_after: '8.000', movement_reserved_after: '2.000', movement_id: '10', movement_type: 'sale', movement_created_at: '2026-12-14T10:00:00Z' },
        { id: 2, sku: 'B-2', name_ar: 'حليب', stock: '4.000', reserved: '0.000', movement_stock_after: '3.000', movement_reserved_after: '0.000', movement_id: '11', movement_type: 'purchase', movement_created_at: '2026-12-14T10:01:00Z' },
        { id: 3, sku: 'C-3', name_ar: 'زيت', stock: '6.000', reserved: '1.000', movement_stock_after: null, movement_reserved_after: null, movement_id: null, movement_type: null, movement_created_at: null }
      ];
      return [];
    },
    get rollbackCount() { return rollbackCount; },
    async transaction(work) {
      const snapshot = new Map([...state].map(([id, row]) => [id, { ...row }]));
      const movementCount = movements.length;
      const auditCount = auditRows.length;
      const tx = {
        async one(sql, values) {
          if (sql.startsWith('INSERT INTO aza_app.audit_log')) {
            const [actor_user_id, action, entity_type, entity_id, details, ip_address] = values;
            const row = { id: nextAuditId++, actor_user_id, action, entity_type, entity_id, details: JSON.parse(details), ip_address };
            auditRows.push(row); return row;
          }
          throw new Error('Unexpected tx.one: ' + sql);
        },
        async many(sql, values) {
          assert.match(sql, /FOR UPDATE/);
          const ids = Array.isArray(values[0]) ? values[0] : [values[0]];
          return ids.map(id => state.get(Number(id))).filter(Boolean).sort((a, b) => a.id - b.id);
        },
        async query(sql, values) {
          if (sql.startsWith('UPDATE aza_app.products')) {
            const row = state.get(Number(values[values.length - 1]));
            if (sql.includes('SET stock =')) {
              row.stock = values[0];
              if (sql.includes('reserved =')) row.reserved = values[1];
            } else row.reserved = values[0];
          } else if (sql.startsWith('INSERT INTO aza_app.stock_movements')) {
            movements.push(values);
          }
          return { rowCount: 1 };
        }
      };
      try { return await work(tx); }
      catch (error) {
        state.clear();
        for (const [id, row] of snapshot) state.set(id, row);
        movements.length = movementCount;
        auditRows.length = auditCount;
        rollbackCount++;
        throw error;
      }
    }
  };
}

async function main() {
  assert.throws(() => createInventoryRepository({}), /transactional/);
  const db = fakeDatabase([
    { id: 1, stock: '10.000', reserved: '2.000', active: true },
    { id: 2, stock: '4.000', reserved: '0.000', active: true }
  ]);
  const repo = createInventoryRepository(db);

  const reserved = await repo.reserveItems([
    { productId: 1, quantity: 2 },
    { productId: 1, quantity: 1.25 }
  ], { referenceId: 77 });
  assert.equal(db.state.get(1).reserved, 5.25, 'duplicate lines are combined before reservation');
  assert.equal(reserved[0].available, 4.75);
  assert.equal(db.movements.length, 1);
  assert.equal(db.movements[0][1], 'reservation');
  assert.equal(db.auditRows.at(-1).action, 'inventory.reserved');

  await assert.rejects(
    repo.reserveItems([{ productId: 1, quantity: 5 }]),
    error => error.status === 409 && error.available === 4.75
  );
  assert.equal(db.state.get(1).reserved, 5.25, 'failed reservation leaves stock unchanged');
  assert.equal(db.auditRows.filter(row => row.action === 'inventory.reserved').length, 1, 'failed reservation leaves no audit event');
  assert.equal(db.rollbackCount, 1);

  await repo.releaseItems([{ productId: 1, quantity: 1.25 }]);
  assert.equal(db.state.get(1).reserved, 4);
  assert.equal(db.auditRows.at(-1).action, 'inventory.released');
  await assert.rejects(repo.releaseItems([{ productId: 1, quantity: 5 }]), error => error.status === 409);

  await repo.fulfillItems([{ productId: 1, quantity: 2 }]);
  assert.equal(db.state.get(1).stock, 8);
  assert.equal(db.state.get(1).reserved, 2);
  assert.equal(db.movements.at(-1)[1], 'sale');
  assert.equal(db.auditRows.at(-1).action, 'inventory.fulfilled');

  const adjusted = await repo.adjustStockCount(1, 9.5, { note: 'جرد فعلي', actorUserId: 7 });
  assert.equal(adjusted.stock, 9.5);
  assert.equal(adjusted.reserved, 2);
  assert.equal(adjusted.available, 7.5);
  assert.equal(adjusted.delta, 1.5);
  assert.equal(db.movements.at(-1)[1], 'adjustment');
  assert.equal(db.movements.at(-1)[2], 1.5);
  assert.equal(db.auditRows.at(-1).action, 'inventory.stock_count_adjusted');
  assert.equal(db.auditRows.at(-1).actor_user_id, 7);

  const unchanged = await repo.adjustStockCount(1, 9.5, { note: 'مراجعة الجرد' });
  assert.equal(unchanged.changed, false);
  assert.equal(db.movements.at(-1)[1], 'adjustment', 'unchanged count creates no extra movement');

  const beforeStocktakeRollbacks = db.rollbackCount;
  await assert.rejects(repo.adjustStockCount(1, 1, { note: 'فرق جرد' }), error => error.status === 409);
  await assert.rejects(repo.adjustStockCount(1, -1, { note: 'فرق جرد' }), error => error.status === 400);
  await assert.rejects(repo.adjustStockCount(1, 2, { note: 'x' }), error => error.status === 400);
  await assert.rejects(repo.adjustStockCount(999, 1, { note: 'فرق جرد' }), error => error.status === 404);
  assert.equal(db.rollbackCount - beforeStocktakeRollbacks, 2, 'reserved-stock and missing-product count attempts roll back');

  await assert.rejects(repo.reserveItems([{ productId: 999, quantity: 1 }]), error => error.status === 404);
  await assert.rejects(repo.reserveItems([{ productId: 2, quantity: 0 }]), /Invalid product/);
  await assert.rejects(repo.reserveItems([{ productId: 2, quantity: 0.0001 }]), error => error.status === 400);
  const fractionalCount = await repo.adjustStockCount(2, 1.001, { note: 'جرد بكمية عشرية' });
  assert.equal(fractionalCount.stock, 1.001, 'valid thousandth precision must not be rejected by floating-point representation');
  assert.equal(fractionalCount.delta, -2.999);
  const reconciliation = await repo.reconcileStockLevels();
  assert.equal(reconciliation.checked, 3);
  assert.equal(reconciliation.matched, 1);
  assert.equal(reconciliation.mismatched, 1);
  assert.equal(reconciliation.untracked, 1);
  assert.deepEqual(reconciliation.items.map(item => item.status), ['mismatch', 'untracked'], 'matched rows are omitted by default');
  assert.equal(reconciliation.items[0].movementStock, 3);
  const fullReconciliation = await repo.reconcileStockLevels({ includeMatched: true, limit: 10 });
  assert.deepEqual(fullReconciliation.items.map(item => item.status), ['matched', 'mismatch', 'untracked']);
  console.log('PASS PostgreSQL inventory repository tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
