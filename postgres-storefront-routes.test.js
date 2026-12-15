'use strict';

const assert = require('node:assert/strict');
const { createPostgresStorefrontRouter } = require('./postgres-storefront-routes');

function fakeExpress() {
  const routes = new Map();
  return {
    Router() {
      return {
        routes,
        get(path, handler) { routes.set(path, handler); }
      };
    }
  };
}

async function invoke(router, path, req = {}) {
  const handler = router.routes.get(path);
  assert.equal(typeof handler, 'function', 'route registered: ' + path);
  const res = {
    locals: {},
    rendered: null,
    jsonBody: null,
    render(view, data) { this.rendered = { view, data }; return this; },
    json(data) { this.jsonBody = data; return this; }
  };
  let forwarded = null;
  await handler({
    path: req.path || path,
    params: req.params || {},
    query: req.query || {},
    user: req.user || null
  }, res, error => { forwarded = error || 'next'; });
  return { res, forwarded };
}

async function main() {
  assert.throws(() => createPostgresStorefrontRouter({ express: fakeExpress() }), /catalog/);
  const calls = [];
  const catalog = {
    async listCategories() { calls.push(['categories']); return [{ id: 1, slug: 'fruits', name_ar: 'فواكه' }]; },
    async listFeatured(limit) { calls.push(['featured', limit]); return [{ id: 2, name_ar: 'تفاح' }]; },
    async listProducts(input) { calls.push(['list', input]); return [{ id: 2, name_ar: 'تفاح' }]; },
    async getActiveProduct(id) { calls.push(['product', id]); return id === '2' ? { id: 2, name_ar: 'تفاح', category_id: 1 } : null; },
    async getRelatedProducts(category, id, limit) { calls.push(['related', category, id, limit]); return [{ id: 3 }]; },
    async searchProducts(input) { calls.push(['search', input]); return [{ id: 2, available: 5 }]; }
  };
  const express = fakeExpress();
  const settingsCalls = [];
  const storeSettings = {
    async getSettings() {
      settingsCalls.push('read');
      return { delivery_fee_per_600: '12.50', free_delivery_threshold: '900', delivery_enabled: true, pickup_enabled: false, notify_new_orders: false, notify_low_stock: false, updated_by: 987, updated_at: 'private' };
    }
  };
  const coupons = { async listActiveOffers() { calls.push(['offers']); return [{ code: 'LIVE10', discount_type: 'percent', discount_value: 10 }]; } };
  const router = createPostgresStorefrontRouter({ express, catalog, storeSettings, coupons });

  const home = await invoke(router, '/', { path: '/' });
  assert.equal(home.res.rendered.view, 'home');
  assert.equal(home.res.rendered.data.featured.length, 1);
  assert.equal(home.res.locals.categories[0].slug, 'fruits');
  assert.equal(home.res.rendered.data.offers[0].code, 'LIVE10', 'homepage receives active offers');

  const guestCart = await invoke(router, '/cart', { path: '/cart' });
  assert.equal(guestCart.res.rendered.view, 'cart');
  assert.equal(guestCart.res.rendered.data.user, null);
  const customerCart = await invoke(router, '/cart', { path: '/cart', user: { id: 7, name: 'Customer' } });
  assert.equal(customerCart.res.rendered.data.user.id, 7);

  const listing = await invoke(router, '/products', {
    path: '/products', query: { q: 'تفاح', category: 'fruits', sort: 'price_asc' }
  });
  assert.equal(listing.res.rendered.view, 'products');
  assert.equal(listing.res.rendered.data.q, 'تفاح');
  assert.equal(listing.res.rendered.data.category, 'fruits');
  assert.deepEqual(calls.find(call => call[0] === 'list')[1], {
    query: 'تفاح', category: 'fruits', sort: 'price_asc', limit: 100
  });

  const detail = await invoke(router, '/products/:id', { path: '/products/2', params: { id: '2' } });
  assert.equal(detail.res.rendered.view, 'product');
  assert.equal(detail.res.rendered.data.related[0].id, 3);

  const missing = await invoke(router, '/products/:id', { path: '/products/999', params: { id: '999' } });
  assert.equal(missing.forwarded, 'next');

  const publicSettings = await invoke(router, '/api/store-settings');
  assert.deepEqual(publicSettings.res.jsonBody, { delivery_fee_per_600: 12.5, free_delivery_threshold: 900, delivery_enabled: true, pickup_enabled: false });
  assert.deepEqual(settingsCalls, ['read']);
  assert.equal(JSON.stringify(publicSettings.res.jsonBody).includes('notify_'), false);
  assert.equal(JSON.stringify(publicSettings.res.jsonBody).includes('updated_by'), false);

  const api = await invoke(router, '/api/products', { query: { q: 'تفاح', all: '1' } });
  assert.equal(api.res.jsonBody[0].available, 5);
  assert.deepEqual(calls.find(call => call[0] === 'search')[1], { query: 'تفاح', limit: 500 });

  console.log('PASS PostgreSQL storefront route tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
