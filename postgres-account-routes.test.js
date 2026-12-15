'use strict';

const assert = require('node:assert/strict');
const { createPostgresAccountRouter } = require('./postgres-account-routes');

function fakeExpress() {
  const routes = new Map();
  return {
    Router() {
      return {
        routes,
        get(path, ...handlers) { routes.set('GET ' + path, handlers); },
        post(path, ...handlers) { routes.set('POST ' + path, handlers); }
      };
    }
  };
}

async function invoke(router, key, req = {}) {
  const handlers = router.routes.get(key);
  assert.ok(handlers, 'route registered: ' + key);
  const res = {
    locals: {}, rendered: null, redirectTo: null, statusCode: 200,
    render(view, data) { this.rendered = { view, data }; return this; },
    status(code) { this.statusCode = code; return this; },
    redirect(path) { this.redirectTo = path; return this; }
  };
  let error = null;
  const next = e => { if (e) error = e; };
  for (const handler of handlers) await handler(req, res, next);
  if (error) throw error;
  return res;
}

async function main() {
  const calls = [];
  const orders = {
    async listCustomerOrders(id, limit) { calls.push(['orders', id, limit]); return [{ id: 3 }]; },
    async getCustomerOrder(id, owner) { calls.push(['detail', id, owner]); return owner === 7 ? { order: { id: 3, order_number: 'AZA-3' }, items: [], events: [] } : null; },
    async cancelCustomerOrder(id, owner) { calls.push(['cancel', id, owner]); return { status: 'CANCELLED' }; },
    async respondToFinalPrice(id, owner, approved) { calls.push(['final-price', id, owner, approved]); return { approved, status: approved ? 'PREPARING' : 'CANCELLED' }; }
  };
  const notifications = {
    async listNotifications(id, options) { calls.push(['notifications', id, options]); return [{ id: 5, read: false }]; },
    async markAllRead(id) { calls.push(['read', id]); return { updated: 1 }; }
  };
  const customerPayments = {
    async listPayments(id, options) { calls.push(['payments', id, options]); return [{ id: 2, amount: '25.00' }]; },
    async getBalance(id) { calls.push(['balance', id]); return { id, balance: '40.50' }; }
  };
  const requireAuth = (req, res, next) => {
    if (!req.user) return res.status(401).redirect('/login');
    next();
  };
  const qrCalls = [];
  const router = createPostgresAccountRouter({
    express: fakeExpress(), orders, notifications, customerPayments, requireAuth,
    async qrDataUrl(token) { qrCalls.push(token); return 'data:image/png;base64,test-qr'; }
  });

  const account = await invoke(router, 'GET /account', { user: { id: 7, name: 'Customer', balance: 0 } });
  assert.equal(account.rendered.view, 'account');
  assert.equal(account.rendered.data.user.balance, 40.5);
  assert.equal(account.rendered.data.orders.length, 1);
  assert.equal(account.rendered.data.notifications.length, 1);
  assert.equal(account.rendered.data.payments.length, 1);

  const detail = await invoke(router, 'GET /account/orders/:id', { user: { id: 7 }, params: { id: '3' } });
  assert.equal(detail.rendered.view, 'order');
  assert.equal(detail.rendered.data.qr, null, 'an order without a confirmation token does not show a QR');
  assert.equal(calls.find(x => x[0] === 'detail')[2], 7, 'owner ID is always taken from the authenticated session');

  orders.getCustomerOrder = async (id, owner) => owner === 7 ? { order: { id: 3, order_number: 'AZA-3', status: 'CONFIRMED', qr_token: 'signed-order-token' }, items: [], events: [] } : null;
  const confirmedDetail = await invoke(router, 'GET /account/orders/:id', { user: { id: 7 }, params: { id: '3' } });
  assert.equal(confirmedDetail.rendered.data.qr, 'data:image/png;base64,test-qr');
  assert.deepEqual(qrCalls, ['signed-order-token'], 'confirmed customer orders render their stored signed QR token');

  for (const inactiveOrder of [
    { status: 'DELIVERED', customer_approval_status: 'approved' },
    { status: 'CANCELLED', customer_approval_status: 'rejected' },
    { status: 'PREPARING', customer_approval_status: 'pending' }
  ]) {
    orders.getCustomerOrder = async () => ({ order: { id: 3, order_number: 'AZA-3', qr_token: 'signed-order-token', ...inactiveOrder }, items: [], events: [] });
    const hiddenQr = await invoke(router, 'GET /account/orders/:id', { user: { id: 7 }, params: { id: '3' } });
    assert.equal(hiddenQr.rendered.data.qr, null, 'QR is hidden for delivered, cancelled, or awaiting-customer-approval orders');
  }
  assert.deepEqual(qrCalls, ['signed-order-token'], 'inactive orders do not generate or expose a QR image');

  orders.getCustomerOrder = async (id, owner) => owner === 7 ? { order: { id: 3, order_number: 'AZA-3' }, items: [], events: [] } : null;
  const denied = await invoke(router, 'GET /account/orders/:id', { user: { id: 8 }, params: { id: '3' } });
  assert.equal(denied.statusCode, 404);
  assert.equal(denied.rendered.view, 'error');

  const approved = await invoke(router, 'POST /account/orders/:id/final-price', {
    user: { id: 7 }, params: { id: '3' }, body: { decision: 'approve' }
  });
  assert.equal(approved.redirectTo, '/account/orders/3?approved=1');
  assert.ok(calls.some(x => x[0] === 'final-price' && x[2] === 7 && x[3] === true));

  const invalidDecision = await invoke(router, 'POST /account/orders/:id/final-price', {
    user: { id: 7 }, params: { id: '3' }, body: { decision: 'refund' }
  });
  assert.equal(invalidDecision.statusCode, 400);
  assert.equal(invalidDecision.redirectTo, '/account/orders/3?error=invalid_decision');
  assert.equal(calls.filter(x => x[0] === 'final-price').length, 1, 'invalid decisions never reach the repository');

  const rejected = await invoke(router, 'POST /account/orders/:id/final-price', {
    user: { id: 7 }, params: { id: '3' }, body: { decision: 'reject' }
  });
  assert.equal(rejected.redirectTo, '/account/orders/3?cancelled=1');
  assert.ok(calls.some(x => x[0] === 'final-price' && x[2] === 7 && x[3] === false));

  const cancelled = await invoke(router, 'POST /account/orders/:id/cancel', { user: { id: 7 }, params: { id: '3' } });
  assert.equal(cancelled.redirectTo, '/account/orders/3?cancelled=1');
  assert.ok(calls.some(x => x[0] === 'cancel' && x[2] === 7));

  const read = await invoke(router, 'POST /account/notifications/read', { user: { id: 7 } });
  assert.equal(read.redirectTo, '/account#notifications');
  assert.ok(calls.some(x => x[0] === 'read' && x[1] === 7));

  console.log('PASS PostgreSQL customer account route tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
