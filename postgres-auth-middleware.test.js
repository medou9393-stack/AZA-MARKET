'use strict';

const assert = require('node:assert/strict');
const { createPostgresSessionMiddleware, readCookie, COOKIE_NAME } = require('./postgres-auth-middleware');

async function invoke(middleware, cookie = '', secure = false) {
  const req = { headers: { cookie }, secure };
  const res = { locals: {}, cookies: [], cookie(name, value, options) { this.cookies.push({ name, value, options }); } };
  let nextError = null;
  let nextCalls = 0;
  await middleware(req, res, error => { nextError = error || null; nextCalls++; });
  return { req, res, nextError, nextCalls };
}

async function main() {
  assert.equal(readCookie('other=x; aza_session=abc%2Fdef'), 'abc/def');
  assert.equal(readCookie('aza_session=%E0%A4%A'), null);
  assert.equal(readCookie('other=x'), null);
  assert.throws(() => createPostgresSessionMiddleware(), /auth service/);

  const calls = [];
  const service = {
    async resolveSession(token) {
      calls.push(['resolve', token]);
      if (token === 'valid-token-which-is-long-enough') {
        return {
          csrfToken: 'c'.repeat(32), expiresAt: '2027-01-01T00:00:00.000Z',
          user: { id: 42, name: 'Customer', role: 'customer' }
        };
      }
      return null;
    },
    async createGuestSession() {
      calls.push(['guest']);
      return { token: 'new-guest-token-which-is-long-enough', csrfToken: 'g'.repeat(32), expiresAt: '2027-01-08T00:00:00.000Z' };
    }
  };
  const middleware = createPostgresSessionMiddleware({ authService: service, isProduction: true });

  const guest = await invoke(middleware);
  assert.equal(guest.nextCalls, 1);
  assert.equal(guest.nextError, null);
  assert.equal(guest.req.user, null);
  assert.equal(guest.req.session.rawToken, 'new-guest-token-which-is-long-enough');
  assert.equal(guest.req.session.csrf_token, 'g'.repeat(32));
  assert.equal(guest.res.locals.csrfToken, 'g'.repeat(32));
  assert.equal(guest.res.cookies.length, 1);
  assert.equal(guest.res.cookies[0].name, COOKIE_NAME);
  assert.equal(guest.res.cookies[0].options.httpOnly, true);
  assert.equal(guest.res.cookies[0].options.secure, true);
  assert.equal(guest.res.cookies[0].options.sameSite, 'lax');

  const authenticated = await invoke(middleware, 'aza_session=valid-token-which-is-long-enough');
  assert.equal(authenticated.req.user.id, 42);
  assert.equal(authenticated.req.session.user_id, 42);
  assert.equal(authenticated.res.cookies.length, 0, 'valid sessions do not rotate on every request');

  const expired = await invoke(middleware, 'aza_session=expired-token-long-enough');
  assert.equal(expired.req.user, null);
  assert.equal(expired.res.cookies.length, 1, 'invalid sessions are replaced with a guest session');

  const failing = createPostgresSessionMiddleware({
    authService: { resolveSession: async () => { throw new Error('database unavailable'); }, createGuestSession: async () => null }
  });
  const errorResult = await invoke(failing, 'aza_session=valid-token-which-is-long-enough');
  assert.equal(errorResult.nextCalls, 1);
  assert.match(errorResult.nextError.message, /database unavailable/);
  assert.ok(calls.some(call => call[0] === 'resolve'));
  console.log('PASS PostgreSQL async session middleware tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
