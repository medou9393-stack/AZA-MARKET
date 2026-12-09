'use strict';

const assert = require('node:assert/strict');
const { createPostgresDatabase } = require('./postgres');

function fakePool() {
  const calls = [];
  let releases = 0;
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql === 'SELECT value FROM sample WHERE id=$1') {
        return { rows: [{ value: values[0] }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() { releases++; }
  };
  return {
    calls,
    get releases() { return releases; },
    async query(sql, values) {
      calls.push({ sql, values, scope: 'pool' });
      return { rows: [{ value: values?.[0] ?? 'pool' }], rowCount: 1 };
    },
    async connect() { return client; }
  };
}

async function main() {
  assert.throws(() => createPostgresDatabase(null), /pool/);

  const pool = fakePool();
  const db = createPostgresDatabase(pool);

  assert.deepEqual(await db.one('SELECT value FROM sample WHERE id=$1', [7]), { value: 7 });
  assert.deepEqual(await db.many('SELECT value FROM sample WHERE id=$1', [8]), [{ value: 8 }]);

  const value = await db.transaction(async tx => {
    const row = await tx.one('SELECT value FROM sample WHERE id=$1', [42]);
    assert.equal(row.value, 42);
    await tx.query('UPDATE sample SET value=$1', [43]);
    return 'committed';
  });
  assert.equal(value, 'committed');
  assert.deepEqual(pool.calls.slice(-4).map(call => call.sql), [
    'BEGIN',
    'SELECT value FROM sample WHERE id=$1',
    'UPDATE sample SET value=$1',
    'COMMIT'
  ]);
  assert.equal(pool.releases, 1);

  const failingPool = fakePool();
  const failingDb = createPostgresDatabase(failingPool);
  await assert.rejects(
    failingDb.transaction(async tx => {
      await tx.query('UPDATE sample SET value=$1', [99]);
      throw new Error('simulate failure');
    }),
    /simulate failure/
  );
  assert.deepEqual(failingPool.calls.map(call => call.sql), [
    'BEGIN',
    'UPDATE sample SET value=$1',
    'ROLLBACK'
  ]);
  assert.equal(failingPool.releases, 1);

  const badIsolationPool = fakePool();
  const badIsolationDb = createPostgresDatabase(badIsolationPool);
  await assert.rejects(
    badIsolationDb.transaction(async () => {}, { isolationLevel: 'NOT VALID' }),
    /Unsupported transaction isolation level/
  );
  assert.deepEqual(badIsolationPool.calls.map(call => call.sql), ['BEGIN', 'ROLLBACK']);
  assert.equal(badIsolationPool.releases, 1);

  console.log('PASS PostgreSQL async adapter transaction tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
