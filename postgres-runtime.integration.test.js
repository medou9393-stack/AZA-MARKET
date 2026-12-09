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
  // Match the production EJS setup so auth pages exercise their real templates.
  app.set('view engine', 'ejs');
  app.set('views', __dirname);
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

    // Exercise real customer registration and login through Express and PostgreSQL.
    const registerPage = await request(base, '/register');
    assert.equal(registerPage.status, 200);
    const registerCookie = registerPage.headers.get('set-cookie')?.split(';')[0] || '';
    assert.match(registerCookie, /^aza_session=/);
    const registerToken = decodeURIComponent(registerCookie.slice('aza_session='.length));
    const registerHash = sha256(registerToken);
    const registerSession = await managed.pool.query(
      'SELECT csrf_token,user_id FROM aza_app.sessions WHERE token_hash=$1',
      [registerHash]
    );
    assert.equal(registerSession.rowCount, 1, 'registration starts from a persisted guest session');
    assert.equal(registerSession.rows[0].user_id, null);
    const registrationCsrf = registerSession.rows[0].csrf_token;
    const email = 'ci-customer-' + require('node:crypto').randomUUID() + '@example.com';
    const password = 'CI-customer-password-2026';
    const registrationBody = new URLSearchParams({
      name: 'CI Customer',
      email,
      phone: '0612345678',
      address: 'Agadir',
      password
    });
    const registered = await request(base, '/register', {
      method: 'POST',
      headers: {
        Cookie: registerCookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-CSRF-Token': registrationCsrf
      },
      body: registrationBody.toString()
    });
    assert.equal(registered.status, 302, 'valid customer registration succeeds');
    assert.equal(registered.headers.get('location'), '/account');
    const customerCookie = registered.headers.get('set-cookie')?.split(';')[0] || '';
    assert.match(customerCookie, /^aza_session=/);
    assert.match(registered.headers.get('set-cookie') || '', /HttpOnly/i);
    assert.match(registered.headers.get('set-cookie') || '', /SameSite=Lax/i);
    assert.match(registered.headers.get('set-cookie') || '', /Secure/i);
    const customerToken = decodeURIComponent(customerCookie.slice('aza_session='.length));
    const customerHash = sha256(customerToken);
    assert.notEqual(customerHash, registerHash, 'registration rotates the guest session token');

    const customerRow = await managed.pool.query(
      'SELECT id,name,email,phone,role,password_hash FROM aza_app.users WHERE lower(email)=lower($1)',
      [email]
    );
    assert.equal(customerRow.rowCount, 1, 'customer is persisted');
    assert.equal(customerRow.rows[0].role, 'customer');
    assert.equal(customerRow.rows[0].name, 'CI Customer');
    assert.notEqual(customerRow.rows[0].password_hash, password, 'password is never stored in plaintext');
    assert.match(customerRow.rows[0].password_hash, /^[a-f0-9]{32}:[a-f0-9]{128}$/i);

    const registeredSession = await managed.pool.query(
      'SELECT user_id,csrf_token,expires_at FROM aza_app.sessions WHERE token_hash=$1',
      [customerHash]
    );
    assert.equal(registeredSession.rowCount, 1, 'authenticated customer session is persisted');
    assert.equal(Number(registeredSession.rows[0].user_id), Number(customerRow.rows[0].id));
    assert.ok(new Date(registeredSession.rows[0].expires_at).getTime() > Date.now());
    const guestAfterRegister = await managed.pool.query(
      'SELECT 1 FROM aza_app.sessions WHERE token_hash=$1',
      [registerHash]
    );
    assert.equal(guestAfterRegister.rowCount, 0, 'registration revokes the previous guest session');

    const resolvedCustomer = await runtime.authService.resolveSession(customerToken);
    assert.equal(Number(resolvedCustomer.user.id), Number(customerRow.rows[0].id));
    assert.equal(resolvedCustomer.user.email, email);
    assert.equal(resolvedCustomer.user.role, 'customer');

    const loginCsrfBlocked = await request(base, '/login', {
      method: 'POST',
      headers: {
        Cookie: customerCookie,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({ email, password }).toString()
    });
    assert.equal(loginCsrfBlocked.status, 403, 'login rejects a state-changing request without a CSRF token');

    const badLogin = await request(base, '/login', {
      method: 'POST',
      headers: {
        Cookie: customerCookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-CSRF-Token': registeredSession.rows[0].csrf_token
      },
      body: new URLSearchParams({ email, password: 'incorrect-password' }).toString()
    });
    assert.equal(badLogin.status, 401, 'invalid customer credentials are rejected');

    const login = await request(base, '/login', {
      method: 'POST',
      headers: {
        Cookie: customerCookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-CSRF-Token': registeredSession.rows[0].csrf_token
      },
      body: new URLSearchParams({ email: email.toUpperCase(), password, next: '/account' }).toString()
    });
    assert.equal(login.status, 302, 'valid customer login succeeds');
    assert.equal(login.headers.get('location'), '/account');
    const loginCookie = login.headers.get('set-cookie')?.split(';')[0] || '';
    assert.match(loginCookie, /^aza_session=/);
    assert.match(login.headers.get('set-cookie') || '', /HttpOnly/i);
    assert.match(login.headers.get('set-cookie') || '', /SameSite=Lax/i);
    assert.match(login.headers.get('set-cookie') || '', /Secure/i);
    const loginToken = decodeURIComponent(loginCookie.slice('aza_session='.length));
    const loginHash = sha256(loginToken);
    assert.notEqual(loginHash, customerHash, 'login rotates the session token');
    const loginSession = await managed.pool.query(
      'SELECT user_id FROM aza_app.sessions WHERE token_hash=$1',
      [loginHash]
    );
    assert.equal(loginSession.rowCount, 1, 'login creates a persisted authenticated session');
    assert.equal(Number(loginSession.rows[0].user_id), Number(customerRow.rows[0].id));
    const previousLoginSession = await managed.pool.query(
      'SELECT 1 FROM aza_app.sessions WHERE token_hash=$1',
      [customerHash]
    );
    assert.equal(previousLoginSession.rowCount, 0, 'login revokes the prior session');
    const resolvedLogin = await runtime.authService.resolveSession(loginToken);
    assert.equal(Number(resolvedLogin.user.id), Number(customerRow.rows[0].id));

    // Duplicate registration is rejected without creating a second customer.
    const duplicatePage = await request(base, '/register');
    assert.equal(duplicatePage.status, 200);
    const duplicateCookie = duplicatePage.headers.get('set-cookie')?.split(';')[0] || '';
    const duplicateToken = decodeURIComponent(duplicateCookie.slice('aza_session='.length));
    const duplicateSession = await managed.pool.query(
      'SELECT csrf_token FROM aza_app.sessions WHERE token_hash=$1',
      [sha256(duplicateToken)]
    );
    assert.equal(duplicateSession.rowCount, 1);
    const duplicateCsrf = duplicateSession.rows[0].csrf_token;
    const csrfBlockedRegistration = await request(base, '/register', {
      method: 'POST',
      headers: { Cookie: duplicateCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        name: 'Duplicate Customer', email, phone: '0612345678',
        address: 'Agadir', password
      }).toString()
    });
    assert.equal(csrfBlockedRegistration.status, 403, 'registration rejects missing CSRF token');
    const duplicateRegistration = await request(base, '/register', {
      method: 'POST',
      headers: {
        Cookie: duplicateCookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-CSRF-Token': duplicateCsrf
      },
      body: new URLSearchParams({
        name: 'Duplicate Customer', email, phone: '0612345678',
        address: 'Agadir', password
      }).toString()
    });
    assert.equal(duplicateRegistration.status, 409, 'duplicate customer email is rejected');
    const duplicateCount = await managed.pool.query(
      'SELECT count(*)::int AS count FROM aza_app.users WHERE lower(email)=lower($1)',
      [email]
    );
    assert.equal(duplicateCount.rows[0].count, 1, 'duplicate registration does not create another user');

    // Inactive accounts cannot authenticate, even with the correct password.
    const inactiveLoginPage = await request(base, '/login');
    assert.equal(inactiveLoginPage.status, 200);
    const inactiveCookie = inactiveLoginPage.headers.get('set-cookie')?.split(';')[0] || '';
    const inactiveToken = decodeURIComponent(inactiveCookie.slice('aza_session='.length));
    const inactiveSession = await managed.pool.query(
      'SELECT csrf_token FROM aza_app.sessions WHERE token_hash=$1',
      [sha256(inactiveToken)]
    );
    assert.equal(inactiveSession.rowCount, 1);
    await managed.pool.query('UPDATE aza_app.users SET active=FALSE WHERE id=$1', [customerRow.rows[0].id]);
    const inactiveLogin = await request(base, '/login', {
      method: 'POST',
      headers: {
        Cookie: inactiveCookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-CSRF-Token': inactiveSession.rows[0].csrf_token
      },
      body: new URLSearchParams({ email, password }).toString()
    });
    assert.equal(inactiveLogin.status, 401, 'inactive customer cannot log in with a valid password');
    assert.equal(inactiveLogin.headers.get('set-cookie'), null, 'inactive login does not issue an authenticated cookie');
    assert.equal(await runtime.authService.resolveSession(loginToken), null, 'deactivated account sessions no longer resolve');

    console.log('PASS real Express + PostgreSQL runtime integration (health, readiness, settings, CSRF, guest logout, customer registration, password hashing, login, duplicate email rejection, inactive account denial, session rotation and revocation)');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await managed.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
