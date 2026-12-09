'use strict';

const assert = require('node:assert/strict');
const { createPostgresHealthService, REQUIRED_TABLES } = require('./postgres-health');

async function main() {
  assert.throws(() => createPostgresHealthService({}), /adapter/);
  const calls = [];
  const ready = createPostgresHealthService({
    async one(sql) { calls.push(sql); return { ok: 1 }; },
    async many(sql) { calls.push(sql); return REQUIRED_TABLES.map(table_name => ({ table_name })); }
  });
  assert.deepEqual(await ready.liveness(), { live: true });
  assert.deepEqual(await ready.readiness(), { ready: true, schema: 'aza_app', missingTables: [] });
  assert.equal(calls.length, 2);

  const incomplete = createPostgresHealthService({
    async one() { return { ok: 1 }; },
    async many() { return [{ table_name: 'users' }, { table_name: 'products' }]; }
  });
  const state = await incomplete.readiness();
  assert.equal(state.ready, false);
  assert.ok(state.missingTables.includes('orders'));
  assert.ok(state.missingTables.includes('audit_log'));

  const unavailable = createPostgresHealthService({
    async one() { throw new Error('private connection detail'); },
    async many() { throw new Error('unreachable'); }
  });
  const down = await unavailable.readiness();
  assert.equal(down.ready, false);
  assert.equal(down.reason, 'database_unavailable');
  assert.equal(JSON.stringify(down).includes('private connection detail'), false);
  console.log('PASS PostgreSQL health and readiness tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
