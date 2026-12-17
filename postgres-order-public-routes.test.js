'use strict';

const assert = require('node:assert/strict');
const { createPostgresOrderPublicRouter } = require('./postgres-order-public-routes');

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
    rendered: null, jsonBody: null, statusCode: 200,
    render(view, data) { this.rendered = { view, data }; return this; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.jsonBody = data; return this; }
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
    async createOrder(input) { calls.push(['create', input]); return { id: 4, order_number: input.orderNumber, total: 42 }; },
    async getOrderForTracking(number, phone) {
      calls.push(['track', number, phone]);
      return number === 'AZA-4' && phone === '0612345678'
        ? { order: { id: 4, order_number: number }, items: [{ name_snapshot: 'تفاح' }], events: [{ status: 'NEW' }] }
        : null;
    }
  };
  const limiter = (_req, _res, next) => next();
  const requireAuth = (req, res, next) => { if (!req.user) return res.status(401).json({ error: 'unauthorized' }); next(); };
  const router = createPostgresOrderPublicRouter({
    express: fakeExpress(), orders, requireAuth, authRateLimit: limiter,
    createOrderNumber: () => 'AZA-TEST-123'
  });

  const page = await invoke(router, 'GET /track', {});
  assert.equal(page.rendered.view, 'track');
  assert.equal(page.rendered.data.order, null);

  const tracked = await invoke(router, 'POST /track', { body: { order_number: 'AZA-4', phone: '0612345678' } });
  assert.equal(tracked.rendered.data.order.order_number, 'AZA-4');
  assert.equal(tracked.rendered.data.items[0].name_snapshot, 'تفاح');

  const notFound = await invoke(router, 'POST /track', { body: { order_number: 'AZA-4', phone: '000' } });
  assert.equal(notFound.rendered.data.order, null);
  assert.ok(notFound.rendered.data.error);

  const created = await invoke(router, 'POST /api/orders', {
    user: { id: 7, name: 'Customer', phone: '0612345678' },
    body: { fulfillment: 'pickup', items: [{ product_id: 2, quantity: 1 }], customer_name: 'Impersonated Name', phone: '0999999999' }
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.jsonBody.order_number, 'AZA-TEST-123');
  assert.equal(created.jsonBody.tracking_url, '/track');
  assert.equal(calls.find(call => call[0] === 'create')[1].userId, 7);
  assert.equal(calls.find(call => call[0] === 'create')[1].customerName, 'Customer');
  assert.equal(calls.find(call => call[0] === 'create')[1].phone, '0612345678', 'phone comes from the authenticated account, not the browser');
  assert.equal(calls.find(call => call[0] === 'create')[1].items[0].product_id, 2);

  const unsupported = await invoke(router, 'POST /api/orders', {
    user: { id: 7, name: 'Customer', phone: '0612345678' },
    body: { fulfillment: 'pickup', paymentMethod: 'card', items: [{ product_id: 2, quantity: 1 }] }
  });
  assert.equal(unsupported.statusCode, 400);
  assert.match(unsupported.jsonBody.error, /الدفع نقداً فقط/);

  const unauthenticated = await invoke(router, 'POST /api/orders', {
    body: { fulfillment: 'pickup', items: [{ id: 2, quantity: 1 }] }
  });
  assert.equal(unauthenticated.statusCode, 401);
  assert.equal(calls.filter(call => call[0] === 'create').length, 1);

  console.log('PASS PostgreSQL public order route tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
