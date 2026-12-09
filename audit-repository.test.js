'use strict';

const assert = require('node:assert/strict');
const { createAuditRepository } = require('./audit.repository');

function fakeDatabase() {
  const rows = [];
  let nextId = 1;
  return {
    rows,
    async one(sql, values) {
      assert.match(sql, /INSERT INTO aza_app\.audit_log/);
      const [actor_user_id, action, entity_type, entity_id, details, ip_address] = values;
      const row = { id: nextId++, actor_user_id, action, entity_type, entity_id,
        details: JSON.parse(details), ip_address, created_at: new Date().toISOString() };
      rows.push(row);
      return row;
    },
    async many(sql, values) {
      const [actor, action, entityType, query, pattern, limit] = values;
      return rows.filter(row => (actor == null || row.actor_user_id === actor) &&
        (action == null || row.action === action) &&
        (entityType == null || row.entity_type === entityType) && (!query || row.action.includes(query) || row.entity_type.includes(query) || String(row.entity_id || '').includes(query) || String(row.actor_name || '').includes(query)))
        .sort((a, b) => b.id - a.id).slice(0, limit);
    }
  };
}

async function main() {
  assert.throws(() => createAuditRepository({}), /adapter/);
  const db = fakeDatabase();
  const repo = createAuditRepository(db);
  const created = await repo.record({
    actorUserId: 4, action: 'product.updated', entityType: 'product',
    entityId: 17, details: { changed: ['price'], source: 'admin' }, ipAddress: '127.0.0.1'
  });
  const transactional = await repo.recordInTransaction(db, {
    actorUserId: 4, action: 'product.stock_adjusted', entityType: 'product',
    entityId: 17, details: { quantity: 3 }
  });
  assert.equal(transactional.action, 'product.stock_adjusted');
  assert.equal(created.actor_user_id, 4);
  assert.deepEqual(created.details, { changed: ['price'], source: 'admin' });
  await repo.record({ action: 'order.created', entityType: 'order', entityId: 22 });
  await repo.record({ actorUserId: 5, action: 'product.updated', entityType: 'product', entityId: 18 });
  assert.equal((await repo.list()).length, 4);
  assert.equal((await repo.list({ actorUserId: 4 })).length, 2);
  assert.equal((await repo.list({ action: 'product.updated', entityType: 'product' })).length, 2);
  assert.equal((await repo.list({ limit: 500 })).length, 4);
  assert.equal((await repo.list({ query: 'product' })).length, 3);
  await assert.rejects(repo.record({ action: '', entityType: 'product' }), error => error.status === 400);
  await assert.rejects(repo.record({ action: 'x', entityType: 'y', details: ['not', 'object'] }), error => error.status === 400);
  await assert.rejects(repo.record({ actorUserId: 0, action: 'x', entityType: 'y' }), error => error.status === 400);
  await assert.rejects(repo.record({ action: 'x', entityType: 'y', details: { large: 'x'.repeat(11000) } }), error => error.status === 400);
  await assert.rejects(repo.list({ actorUserId: -1 }), error => error.status === 400);
  await assert.rejects(repo.list({ limit: 0 }), error => error.status === 400);
  console.log('PASS PostgreSQL audit repository tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
