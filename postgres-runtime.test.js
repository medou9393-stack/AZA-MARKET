'use strict';

const assert = require('node:assert/strict');
const { createPostgresRuntime } = require('./postgres-runtime');
const { normalizePermissions, DEFAULT_STAFF_PERMISSIONS } = require('./staff-permissions');

function fakeExpress() {
  return {
    Router() {
      return {
        stack: [],
        routes: [],
        use(...args) { this.stack.push(args); },
        get(path, ...handlers) { this.routes.push(['GET', path, ...handlers]); },
        post(path, ...handlers) { this.routes.push(['POST', path, ...handlers]); }
      };
    }
  };
}

async function main() {
  assert.throws(() => createPostgresRuntime({}), /Express/);
  assert.deepEqual(normalizePermissions(undefined), [...DEFAULT_STAFF_PERMISSIONS]);
  assert.deepEqual(normalizePermissions([]), []);
  assert.deepEqual(normalizePermissions(['orders','orders']), ['orders']);
  assert.throws(() => normalizePermissions(['root.access']), /permission/);
  const express = fakeExpress();
  const pool = { async connect() { return { async query() { return { rows: [], rowCount: 0 }; }, release() {} }; } };
  const csrf = (_req, _res, next) => next();
  const runtime = createPostgresRuntime({
    pool, express, csrfMiddleware: csrf,
    commonLocals: { mad: value => value + ' د.م.' }
  });

  assert.ok(runtime.database);
  for (const name of [
    'catalog', 'catalogAdmin', 'inventory', 'orders', 'users', 'notifications',
    'suppliers', 'purchases', 'sales', 'customerPayments', 'expenses', 'reports', 'cashRegister', 'audit', 'storeSettings', 'coupons'
  ]) assert.ok(runtime.repositories[name], 'missing repository ' + name);

  assert.equal(runtime.router.stack.length, 11);
  assert.equal(runtime.router.stack[0][0], runtime.healthRouter);
  assert.equal(runtime.router.stack[1][0], runtime.middleware.session);
  assert.equal(runtime.router.stack[2][0], runtime.middleware.requestContext);
  assert.equal(runtime.router.stack[3][0], csrf);
  assert.equal(runtime.router.stack[4][0], runtime.routers.auth);
  assert.equal(runtime.router.stack[9][0], runtime.routers.adminUi);
  assert.equal(runtime.router.stack[10][0], runtime.routers.operations);
  assert.ok(runtime.healthRouter.routes.some(route => route[0] === 'GET' && route[1] === '/health/live'));
  assert.ok(runtime.healthRouter.routes.some(route => route[0] === 'GET' && route[1] === '/health/ready'));
  assert.ok(runtime.routers.auth.routes.length > 0);
  assert.ok(runtime.routers.storefront.routes.length > 0);
  assert.ok(runtime.routers.publicOrders.routes.length > 0);
  assert.ok(runtime.routers.account.routes.length > 0);
  assert.ok(runtime.routers.orderAdmin.routes.length > 0);
  assert.ok(runtime.routers.operations.routes.length > 0);
  assert.ok(runtime.routers.adminUi.routes.some(route => route[0] === 'GET' && route[1] === '/admin/pg'));
  assert.equal(runtime.routers.adminUi.routes[0][2], runtime.guards.requireStaff);

  function response() {
    return { statusCode: 200, body: null,
      status(code) { this.statusCode = code; return this; },
      json(value) { this.body = value; return this; } };
  }
  let called = false;
  let res = response();
  runtime.guards.requireAuth({}, res, () => { called = true; });
  assert.equal(res.statusCode, 401);
  assert.equal(called, false);

  res = response();
  runtime.guards.requireStaff({ user: { role: 'customer' } }, res, () => { called = true; });
  assert.equal(res.statusCode, 403);
  assert.equal(called, false);

  res = response();
  runtime.guards.requireStaff({ user: { role: 'staff' } }, res, () => { called = true; });
  assert.equal(res.statusCode, 200);
  assert.equal(called, true);

  res = response();
  runtime.guards.requirePermission('cash')({ user: { role: 'staff', permissions: ['cash'] } }, res, () => { called = true; });
  assert.equal(res.statusCode, 200);
  res = response();
  runtime.guards.requirePermission('inventory.adjust')({ user: { role: 'staff', permissions: ['cash'] } }, res, () => { called = true; });
  assert.equal(res.statusCode, 403, 'staff without inventory permission is denied');
  res = response();
  runtime.guards.requirePermission('inventory.adjust')({ user: { role: 'admin' } }, res, () => { called = true; });
  assert.equal(res.statusCode, 200, 'admins bypass scoped permission checks');

  res = response();
  runtime.guards.requireAdmin({ user: { role: 'staff' } }, res, () => { called = true; });
  assert.equal(res.statusCode, 403);
  res = response();
  runtime.guards.requireAdmin({ user: { role: 'admin' } }, res, () => { called = true; });
  assert.equal(res.statusCode, 200);

  await assert.rejects(async () => createPostgresRuntime({ pool, express }), /CSRF/);
  console.log('PASS PostgreSQL runtime composition and middleware ordering tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
