'use strict';

const assert = require('node:assert/strict');
const express = require('express');
const { Pool } = require('pg');
const { createPostgresPool } = require('./postgres-pool');
const { createPostgresRuntime } = require('./postgres-runtime');

async function request(base, path, options = {}) {
  return fetch(base + path, { redirect: 'manual', ...options });
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for the PostgreSQL runtime integration test');

  const managed = createPostgresPool({ Pool });
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());

  const csrf = (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const supplied = req.get('x-csrf-token') || req.body?._csrf;
    if (!req.session?.csrf_token || supplied !== req.session.csrf_token) {
      return res.status(403).json({ ok: false, error: 'csrf_invalid' });
    }
    next();
  };

  const runtime = createPostgresRuntime({
    pool: managed.pool,
    express,
    csrfMiddleware: csrf,
    isProduction: true,
    commonLocals: { mad: value => Number(value).toFixed(2) + ' د.م.' }
  });
  app.use(runtime.router);
  app.use((error, _req, res, _next) => {
    res.status(500).json({ ok: false, error: 'internal_error' });
  });

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  const base = 'http://127.0.0.1:' + address.port;

  let cookie = '';
  try {
    const live = await request(base, '/health/live');
    assert.equal(live.status, 200);
    assert.deepEqual(await live.json(), { live: true });

    const ready = await request(base, '/health/ready');
    assert.equal(ready.status, 200);
    const readiness = await ready.json();
    assert.equal(readiness.ready, true);
    assert.deepEqual(readiness.missingTables, []);

    const settings = await request(base, '/api/store-settings');
    assert.equal(settings.status, 200);
    cookie = settings.headers.get('set-cookie')?.split(';')[0] || '';
    assert.match(cookie, /^aza_session=/);
    assert.match(settings.headers.get('set-cookie') || '', /HttpOnly/i);
    assert.match(settings.headers.get('set-cookie') || '', /SameSite=Lax/i);
    const settingsBody = await settings.json();
    assert.equal(typeof settingsBody.delivery_fee_per_600, 'number');
    assert.equal(typeof settingsBody.delivery_enabled, 'boolean');
    assert.equal(typeof settingsBody.pickup_enabled, 'boolean');
    assert.equal(Object.hasOwn(settingsBody, 'notify_new_orders'), false);

    const blocked = await request(base, '/logout', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: ''
    });
    assert.equal(blocked.status, 403, 'CSRF must reject a state-changing request without a token');

    const sessionToken = decodeURIComponent(cookie.slice('aza_session='.length));
    const { sha256 } = require('./auth');
    const sessionRow = await managed.pool.query(
      'SELECT csrf_token FROM aza_app.sessions WHERE token_hash=$1',
      [sha256(sessionToken)]
    );
    assert.equal(sessionRow.rowCount, 1, 'guest session is persisted in PostgreSQL');
    const csrfToken = sessionRow.rows[0].csrf_token;

    const logout = await request(base, '/logout', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-CSRF-Token': csrfToken
      },
      body: ''
    });
    assert.equal(logout.status, 302);
    assert.equal(logout.headers.get('location'), '/');
    const afterLogout = await managed.pool.query(
      'SELECT 1 FROM aza_app.sessions WHERE token_hash=$1',
      [sha256(sessionToken)]
    );
    assert.equal(afterLogout.rowCount, 0, 'logout revokes the PostgreSQL guest session');

    console.log('PASS real Express + PostgreSQL runtime integration (health, readiness, guest session, storefront settings, CSRF, logout)');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await managed.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
