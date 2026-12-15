'use strict';

const assert = require('node:assert/strict');
const { createPostgresPool, buildPoolConfig, DEFAULTS } = require('./postgres-pool');

async function main() {
  assert.throws(() => buildPoolConfig({}), /DATABASE_URL/);
  assert.throws(() => buildPoolConfig({ DATABASE_URL: 'https://example.com/db' }), /protocol/);
  assert.throws(() => buildPoolConfig({ DATABASE_URL: 'postgres://localhost' }), /database name/);
  assert.throws(() => buildPoolConfig({
    PGHOST: 'db.example', PGDATABASE: 'aza', PGUSER: 'app', PGPOOL_MAX: '999'
  }), /PGPOOL_MAX/);

  const config = buildPoolConfig({
    DATABASE_URL: 'postgresql://app:secret@db.example/aza',
    PGSSLMODE: 'verify-full',
    PGPOOL_MAX: '6',
    PG_CONNECT_TIMEOUT_MS: '3000'
  });
  assert.equal(config.max, 6);
  assert.equal(config.connectionTimeoutMillis, 3000);
  assert.deepEqual(config.ssl, { rejectUnauthorized: true });
  assert.equal(config.password, undefined, 'URL credentials are not copied into separately logged fields');
  assert.equal(DEFAULTS.max, 10);

  const configs = [];
  let queryCalls = 0;
  let endCalls = 0;
  class FakePool {
    constructor(value) { configs.push(value); }
    async query(sql) {
      assert.equal(sql, 'SELECT 1 AS ok');
      queryCalls++;
      return { rows: [{ ok: 1 }] };
    }
    async end() { endCalls++; }
  }

  const managed = createPostgresPool({
    Pool: FakePool,
    env: { PGHOST: 'localhost', PGDATABASE: 'aza_test', PGUSER: 'test' }
  });
  assert.equal(configs.length, 1);
  assert.equal(queryCalls, 0, 'pool construction must not connect eagerly');
  assert.equal(managed.config.max, DEFAULTS.max);
  assert.equal(await managed.verify(), true);
  assert.equal(queryCalls, 1);
  const firstClose = managed.close();
  const secondClose = managed.close();
  assert.equal(firstClose, secondClose, 'shutdown is idempotent');
  await firstClose;
  assert.equal(endCalls, 1);
  assert.throws(() => createPostgresPool({ env: {} }), /Pool constructor/);
  console.log('PASS PostgreSQL pool configuration, lazy connection and shutdown tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
