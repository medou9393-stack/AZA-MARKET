'use strict';

const assert = require('node:assert/strict');
const { createPostgresRequestContextMiddleware } = require('./postgres-request-context');

async function invoke(middleware, req) {
  const res = { locals: { existing: 'preserved' } };
  let error;
  let nextCount = 0;
  await middleware(req, res, value => { nextCount++; error = value || null; });
  return { res, error, nextCount };
}

async function main() {
  assert.throws(() => createPostgresRequestContextMiddleware({}), /catalog/);
  const calls = [];
  const middleware = createPostgresRequestContextMiddleware({
    catalog: { async listCategories() { calls.push('categories'); return [{ id: 1, name_ar: 'خضر' }]; } },
    notifications: { async countUnread(id) { calls.push(['unread', id]); return 3; } },
    commonLocals: { statusLabels: { NEW: 'جديد' }, mad: value => value + ' د.م.' }
  });

  const authenticated = await invoke(middleware, {
    session: { csrf_token: 'csrf-1' },
    user: { id: 7, name: 'Customer' },
    path: '/account', query: { page: '2' }
  });
  assert.equal(authenticated.error, null);
  assert.equal(authenticated.nextCount, 1);
  assert.equal(authenticated.res.locals.user.id, 7);
  assert.equal(authenticated.res.locals.csrfToken, 'csrf-1');
  assert.equal(authenticated.res.locals.unreadNotifications, 3);
  assert.deepEqual(authenticated.res.locals.categories, [{ id: 1, name_ar: 'خضر' }]);
  assert.equal(authenticated.res.locals.currentPath, '/account');
  assert.equal(authenticated.res.locals.query.page, '2');
  assert.equal(authenticated.res.locals.appName, 'AZA MARKET');
  assert.equal(authenticated.res.locals.statusLabels.NEW, 'جديد');
  assert.equal(authenticated.res.locals.existing, 'preserved');

  const guest = await invoke(middleware, {
    session: { csrf_token: 'csrf-guest' }, user: null, path: '/', query: {}
  });
  assert.equal(guest.res.locals.unreadNotifications, 0);
  assert.equal(calls.filter(call => Array.isArray(call)).length, 1,
    'guest requests do not query another user notification count');

  const missingSession = await invoke(middleware, { path: '/', query: {} });
  assert.match(missingSession.error.message, /session middleware/);
  assert.equal(missingSession.nextCount, 1);

  const failing = createPostgresRequestContextMiddleware({
    catalog: { async listCategories() { throw new Error('database offline'); } },
    notifications: { async countUnread() { return 0; } }
  });
  const failure = await invoke(failing, { session: {}, user: null });
  assert.equal(failure.error.message, 'database offline');

  console.log('PASS PostgreSQL request context middleware tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
