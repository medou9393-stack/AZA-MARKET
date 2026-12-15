'use strict';

const assert = require('node:assert/strict');
const { createPostgresOrderAdminRouter } = require('./postgres-order-admin-routes');
const { makeOrderToken } = require('./qr');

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
    statusCode: 200, redirectTo: null, body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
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
  const qrToken = makeOrderToken(8);
  let scanOrder = { order: { id: 8, qr_token: qrToken, fulfillment: 'pickup', status: 'READY_FOR_PICKUP' } };
  const orders = {
    async updatePicking(...args) { calls.push(['picking', ...args]); },
    async confirmOrder(...args) { calls.push(['confirm', ...args]); },
    async advanceOrder(...args) { calls.push(['advance', ...args]); return { id: 8, status: 'DELIVERED' }; },
    async getAdminOrder(id) { calls.push(['getAdminOrder', id]); return scanOrder; }
  };
  const requireStaff = (req, res, next) => {
    if (!req.user || !['staff', 'admin'].includes(req.user.role)) return res.status(403).redirect('/');
    next();
  };
  const requirePermission = permission => (req, res, next) => {
    if (req.user?.role === 'admin' || req.user?.permissions?.includes(permission)) return next();
    return res.status(403).json({ ok: false });
  };
  const router = createPostgresOrderAdminRouter({ express: fakeExpress(), orders, requireStaff, requirePermission });
  const staff = { id: 4, name: 'Staff', role: 'staff', permissions: ['orders','scanner'] };

  const picking = await invoke(router, '/admin/picking/:id', {
    user: staff, params: { id: '8' }, body: { rows: [{ id: 22, actual: 1.5, missing_reason: 'نقص الوزن' }] }
  });
  assert.equal(picking.redirectTo, '/admin/picking/8?saved=1');
  assert.equal(calls[0][1], '8');
  assert.equal(calls[0][3], staff.name);
  assert.equal(calls[0][4], staff.id);

  const confirmed = await invoke(router, '/admin/orders/:id/confirm', { user: staff, params: { id: '8' } });
  assert.equal(confirmed.redirectTo, '/admin/orders/8?confirmed=1');
  const confirmedJson = await invoke(router, '/admin/orders/:id/confirm', { user: staff, params: { id: '8' }, headers: { accept: 'application/json' } });
  assert.equal(confirmedJson.body.ok, true, 'admin UI can receive JSON instead of following a legacy redirect');

  const advanced = await invoke(router, '/admin/orders/:id/advance', { user: staff, params: { id: '8' } });
  assert.equal(advanced.redirectTo, '/admin/orders/8?updated=1');
  const advancedJson = await invoke(router, '/admin/orders/:id/advance', { user: staff, params: { id: '8' }, headers: { accept: 'application/json' } });
  assert.equal(advancedJson.body.ok, true, 'advance action supports the PostgreSQL admin UI JSON workflow');
  const pickingJson = await invoke(router, '/admin/picking/:id', { user: staff, params: { id: '8' }, body: { rows: [] }, headers: { accept: 'application/json' } });
  assert.equal(pickingJson.body.ok, true, 'picking action supports the PostgreSQL admin UI JSON workflow');

  const callsBeforeDenied = calls.length;
  const denied = await invoke(router, '/admin/picking/:id', { user: { id: 9, role: 'customer' }, params: { id: '8' }, body: {} });
  assert.equal(denied.statusCode, 403);
  assert.equal(calls.length, callsBeforeDenied, 'unauthorized customers cannot change order preparation');

  const scannerDenied = await invoke(router, '/admin/api/orders/scan', { user: { id: 10, role: 'staff', permissions: ['orders'] }, body: { token: qrToken } });
  assert.equal(scannerDenied.statusCode, 403, 'order permission does not implicitly grant QR handover permission');

  const invalidQr = await invoke(router, '/admin/api/orders/scan', { user: staff, body: { token: 'forged.token' } });
  assert.equal(invalidQr.statusCode, 400);
  assert.equal(invalidQr.body.ok, false);

  const mismatchedQr = await invoke(router, '/admin/api/orders/scan', { user: staff, body: { token: makeOrderToken(9) } });
  assert.equal(mismatchedQr.statusCode, 404, 'a valid signature for a different order cannot pass');

  scanOrder = { order: { id: 8, qr_token: qrToken, fulfillment: 'pickup', status: 'PREPARING' } };
  const earlyQr = await invoke(router, '/admin/api/orders/scan', { user: staff, body: { token: qrToken } });
  assert.equal(earlyQr.statusCode, 409, 'QR cannot complete handover before pickup is ready');

  scanOrder = { order: { id: 8, qr_token: qrToken, fulfillment: 'pickup', status: 'READY_FOR_PICKUP', customer_approval_status: 'pending' } };
  const pendingApprovalQr = await invoke(router, '/admin/api/orders/scan', { user: staff, body: { token: qrToken } });
  assert.equal(pendingApprovalQr.statusCode, 409, 'QR handover waits for the customer final-price decision');
  assert.equal(calls.at(-1)[0], 'getAdminOrder', 'pending approval must not reach order advancement');

  scanOrder = { order: { id: 8, qr_token: qrToken, fulfillment: 'pickup', status: 'READY_FOR_PICKUP', customer_approval_status: 'rejected' } };
  const rejectedApprovalQr = await invoke(router, '/admin/api/orders/scan', { user: staff, body: { token: qrToken } });
  assert.equal(rejectedApprovalQr.statusCode, 409, 'rejected final price cannot be handed over');
  assert.equal(calls.at(-1)[0], 'getAdminOrder', 'rejected approval must not reach order advancement');

  scanOrder = { order: { id: 8, qr_token: qrToken, fulfillment: 'pickup', status: 'READY_FOR_PICKUP' } };
  const handover = await invoke(router, '/admin/api/orders/scan', { user: staff, body: { token: qrToken } });
  assert.equal(handover.body.ok, true);
  assert.equal(calls.at(-1)[0], 'advance');
  assert.equal(calls.at(-1)[1], 8);
  assert.equal(calls.at(-1)[3], staff.id);

  scanOrder = { order: { id: 8, qr_token: qrToken, fulfillment: 'delivery', status: 'PREPARING' } };
  const earlyDeliveryQr = await invoke(router, '/admin/api/orders/scan', { user: staff, body: { token: qrToken } });
  assert.equal(earlyDeliveryQr.statusCode, 409, 'delivery QR cannot complete handover before dispatch');

  scanOrder = { order: { id: 8, qr_token: qrToken, fulfillment: 'delivery', status: 'OUT_FOR_DELIVERY' } };
  const deliveryHandover = await invoke(router, '/admin/api/orders/scan', { user: staff, body: { token: qrToken } });
  assert.equal(deliveryHandover.body.ok, true, 'delivery QR is accepted only after dispatch');
  assert.equal(calls.at(-1)[0], 'advance');
  assert.equal(calls.at(-1)[1], 8);

  console.log('PASS PostgreSQL staff order route tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
