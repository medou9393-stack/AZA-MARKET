'use strict';

const DEFAULTS = Object.freeze({
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000
});

function positiveInteger(value, fallback, name, maximum) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new TypeError(name + ' must be an integer between 1 and ' + maximum);
  }
  return parsed;
}

function buildPoolConfig(env = process.env) {
  const max = positiveInteger(env.PGPOOL_MAX, DEFAULTS.max, 'PGPOOL_MAX', 50);
  const idleTimeoutMillis = positiveInteger(
    env.PG_IDLE_TIMEOUT_MS, DEFAULTS.idleTimeoutMillis, 'PG_IDLE_TIMEOUT_MS', 300000
  );
  const connectionTimeoutMillis = positiveInteger(
    env.PG_CONNECT_TIMEOUT_MS, DEFAULTS.connectionTimeoutMillis, 'PG_CONNECT_TIMEOUT_MS', 60000
  );
  const sslMode = String(env.PGSSLMODE || '').toLowerCase();
  const sslRequired = ['require', 'verify-ca', 'verify-full'].includes(sslMode);

  if (env.DATABASE_URL) {
    let parsed;
    try { parsed = new URL(env.DATABASE_URL); }
    catch (_) { throw new TypeError('DATABASE_URL must be a valid PostgreSQL URL'); }
    if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
      throw new TypeError('DATABASE_URL must use the postgres or postgresql protocol');
    }
    if (!parsed.hostname || !parsed.pathname || parsed.pathname === '/') {
      throw new TypeError('DATABASE_URL must include a database name');
    }
  } else if (!env.PGHOST || !env.PGDATABASE || !env.PGUSER) {
    throw new TypeError('Configure DATABASE_URL or PGHOST, PGDATABASE and PGUSER');
  }

  const config = {
    max,
    idleTimeoutMillis,
    connectionTimeoutMillis,
    application_name: 'aza-market'
  };
  if (env.DATABASE_URL) config.connectionString = env.DATABASE_URL;
  else {
    config.host = env.PGHOST;
    config.port = positiveInteger(env.PGPORT, 5432, 'PGPORT', 65535);
    config.database = env.PGDATABASE;
    config.user = env.PGUSER;
    if (env.PGPASSWORD) config.password = env.PGPASSWORD;
  }
  if (sslRequired) config.ssl = { rejectUnauthorized: true };
  return Object.freeze(config);
}

/**
 * Construct a bounded PostgreSQL pool without opening a connection at import
 * or factory time. The caller injects pg.Pool so this module stays testable.
 */
function createPostgresPool({ Pool, env = process.env } = {}) {
  if (typeof Pool !== 'function') throw new TypeError('The PostgreSQL Pool constructor is required');
  const config = buildPoolConfig(env);
  const pool = new Pool(config);
  if (!pool || typeof pool.query !== 'function' || typeof pool.end !== 'function') {
    throw new TypeError('Pool must implement query() and end()');
  }

  let closePromise = null;
  async function verify() {
    await pool.query('SELECT 1 AS ok');
    return true;
  }
  function close() {
    if (!closePromise) closePromise = Promise.resolve().then(() => pool.end());
    return closePromise;
  }

  return Object.freeze({ pool, config, verify, close });
}

module.exports = { createPostgresPool, buildPoolConfig, DEFAULTS };
