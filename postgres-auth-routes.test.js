'use strict';

const assert = require('node:assert/strict');
const { createPostgresAuthRouter, safeNext } = require('./postgres-auth-routes');

function fakeExpress() {
  const routes = new Map();
  return {
    Router() {
      return {
        routes,
        get(path, ...handlers) { routes.set('GET ' + path, handlers); },
        post(path, ...handlers) { routes.set(path, handlers); }
      };
    }
  };
}
async function call(router, path, req) {
  const handlers = router.routes.get(path);
  assert.ok(handlers, 'route exists: ' + path);
  const res = {
    locals: {}, cookies: [], cleared: [], statusCode: 200, redirectTo: null, rendered: null,
    status(code) { this.statusCode = code; return this; },
    render(view, data) { this.rendered = { view, data }; return this; },
    redirect(target) { this.redirectTo = target; return this; },
    cookie(name, value, options) { this.cookies.push({ name, value, options }); return this; },
    clearCookie(name, options) { this.cleared.push({ name, options }); return this; }
  };
  let error = null;
  const next = e => { if (e) error = e; };
  for (const handler of handlers) await handler(req, res, next);
  if (error) throw error;
  return res;
}

async function main() {
  assert.equal(safeNext('//evil.example'), '/account');
  assert.equal(safeNext('https://evil.example'), '/account');
  assert.equal(safeNext('/products'), '/products');

  const calls = [];
  const auth = {
    async login(input) {
      calls.push(['login', input]);
      return input.password === 'correct-password'
        ? { ok: true, user: { id: 9, name: 'Test', role: 'customer' }, session: { token: 'login-token-abcdefghijklmnopqrstuvwxyz', csrfToken: 'l'.repeat(32), expiresAt: '2027-01-01T00:00:00.000Z' } }
        : { ok: false };
    },
    async register(input) {
      calls.push(['register', input]);
      return { ok: true, user: { id: 10, name: input.name, role: 'customer' }, session: { token: 'register-token-abcdefghijklmnopqrstuvwxyz', csrfToken: 'r'.repeat(32), expiresAt: '2027-01-01T00:00:00.000Z' } };
    },
    async logout(token) { calls.push(['logout', token]); return true; },
    async updateProfile(id, profile) { calls.push(['profile', id, profile]); return { id, ...profile, role: 'customer' }; },
    async changePassword(id, current, next) { calls.push(['password', id, current, next]); return current === 'old-password'; }
  };
  const express = fakeExpress();
  const router = createPostgresAuthRouter({ express, authService: auth, isProduction: true });
  const loginPage = await call(router, 'GET /login', { query: { next: '//evil.example' } });
  assert.equal(loginPage.rendered.view, 'login');
  assert.equal(loginPage.rendered.data.next, '/account');
  assert.equal(loginPage.rendered.data.error, null);
  const registerPage = await call(router, 'GET /register', {});
  assert.equal(registerPage.rendered.view, 'register');
  assert.equal(registerPage.rendered.data.error, null);

  const limiter = router.routes.get('/login')[0];
  let limited = false;
  await limiter({}, {}, () => { limited = true; });
  assert.equal(limited, true);

  const loginReq = { body: { email: 'TEST@EXAMPLE.COM', password: 'correct-password', next: '//evil.example' }, secure: true, session: { rawToken: 'old-guest-token-abcdefghijkl' } };
  const loginRes = await call(router, '/login', loginReq);
  assert.equal(loginRes.redirectTo, '/account');
  assert.equal(loginRes.cookies[0].options.httpOnly, true);
  assert.equal(loginRes.cookies[0].options.secure, true);
  assert.equal(loginReq.user.id, 9);
  assert.ok(calls.some(x => x[0] === 'logout' && x[1] === 'old-guest-token-abcdefghijkl'));

  const badLogin = await call(router, '/login', { body: { email: 'x', password: 'wrong' }, session: {} });
  assert.equal(badLogin.statusCode, 401);
  assert.equal(badLogin.rendered.view, 'login');

  const registerReq = {
    body: { name: 'New Customer', email: 'new@example.com', phone: '+212612345678', password: 'strong-password-123', address: 'Agadir' },
    session: { rawToken: 'guest-session-token-abcdefghijkl' }
  };
  const registerRes = await call(router, '/register', registerReq);
  assert.equal(registerRes.redirectTo, '/account');
  assert.equal(registerReq.user.id, 10);
  assert.equal(calls.find(x => x[0] === 'register')[1].email, 'new@example.com');

  const invalidRegister = await call(router, '/register', {
    body: { name: 'X', email: 'bad', phone: '123', password: 'short' }, session: {}
  });
  assert.equal(invalidRegister.statusCode, 400);
  assert.equal(invalidRegister.rendered.view, 'register');

  const profileReq = { user: { id: 9 }, body: { name: 'Updated Name', phone: '0612345678', address: 'Agadir' } };
  const profileRes = await call(router, '/account/profile', profileReq);
  assert.equal(profileRes.redirectTo, '/account?updated=1');
  assert.equal(profileReq.user.name, 'Updated Name');

  const weakPassword = await call(router, '/account/password', {
    user: { id: 9 }, body: { current_password: 'old-password', new_password: 'short' }
  });
  assert.equal(weakPassword.redirectTo, '/account?error=weak_password');

  const changed = await call(router, '/account/password', {
    user: { id: 9 }, body: { current_password: 'old-password', new_password: 'new-password-123' }
  });
  assert.equal(changed.redirectTo, '/login?password_updated=1');
  assert.equal(changed.cleared[0].name, 'aza_session');

  const logout = await call(router, '/logout', { session: { rawToken: 'logout-session-token-abcdefgh' } });
  assert.equal(logout.redirectTo, '/');
  assert.equal(logout.cleared[0].name, 'aza_session');

  console.log('PASS PostgreSQL authentication route tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
