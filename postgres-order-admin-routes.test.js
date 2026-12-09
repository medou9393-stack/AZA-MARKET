'use strict';

const assert = require('node:assert/strict');
const { createPostgresOrderAdminRouter } = require('./postgres-order-admin-routes');

function fakeExpress() {
  const routes = new Map();
  return {
    Router() {
      return {
        routes,
        post(path, ...handlers) { routes.set(path, handlers); }
      };
    }
  };
}

async function invoke(router, path, req = {}) {
  const handlers = router.routes.get(path);
  assert.ok(handlers);
  const res = {
    statusCode: 200, redirectTo: null,
    status(code) { this.statusCode = code; return this; },
    redirect(url) { this.redirectTo = url; return this; }
  };
  let error = null;
  const next = e => { if (e) error = e; };
  for (const handler of handlers) { await handler(req, res, next); if (res.statusCode >= 400 || res.redirectTo) break; }
  if (error) throw error;
  return res;
}

async function main() {
  const calls = [];
  const orders = {
    async updatePicking(...args) { calls.push(['picking', ...args]); },
    async confirmOrder(...args) { calls.push(['confirm', ...args]); },
    async advanceOrder(...args) { calls.push(['advance', ...args]); }
  };
  const requireStaff = (req, res, next) => {
    if (!req.user || !['staff', 'admin'].includes(req.user.role)) return res.status(403).redirect('/');
    next();
  };
  const router = createPostgresOrderAdminRouter({ express: fakeExpress(), orders, requireStaff });
  const staff = { id: 4, name: 'Staff', role: 'staff' };

  const picking = await invoke(router, '/admin/picking/:id', {
    user: staff, params: { id: '8' }, body: { rows: [{ id: 22, actual: 1.5, missing_reason: 'نقص الوزن' }] }
  });
  assert.equal(picking.redirectTo, '/admin/picking/8?saved=1');
  assert.equal(calls[0][1], '8');
  assert.equal(calls[0][3], staff.name);
  assert.equal(calls[0][4], staff.id);

  const confirmed = await invoke(router, '/admin/orders/:id/confirm', { user: staff, params: { id: '8' } });
  assert.equal(confirmed.redirectTo, '/admin/orders/8?confirmed=1');

  const advanced = await invoke(router, '/admin/orders/:id/advance', { user: staff, params: { id: '8' } });
  assert.equal(advanced.redirectTo, '/admin/orders/8?updated=1');

  const denied = await invoke(router, '/admin/picking/:id', { user: { id: 9, role: 'customer' }, params: { id: '8' }, body: {} });
  assert.equal(denied.statusCode, 403);
  assert.equal(calls.length, 3, 'unauthorized customers cannot change order preparation');

  console.log('PASS PostgreSQL staff order route tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
