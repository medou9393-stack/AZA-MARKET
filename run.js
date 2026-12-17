'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { once } = require('events');
const Database = require('better-sqlite3');

const ROOT = __dirname;
const RUNTIME = path.join(__dirname, 'runtime');
const DB_PATH = path.join(RUNTIME, 'test.db');
// The reports/commerce modules share the database singleton. Configure its test
// path before requiring either module so report assertions read the seeded DB.
process.env.DB_PATH = DB_PATH;
process.env.DATA_DIR = RUNTIME;
process.env.UPLOAD_DIR = path.join(RUNTIME, 'uploads');
const PORT = 3100;
const BASE = `http://127.0.0.1:${PORT}`;
let server;
let db;
let posTestKeyCounter = 0;

class Client {
  constructor() { this.cookie = ''; this.csrf = ''; }
  async request(pathname, options = {}) {
    const headers = { ...(options.headers || {}) };
    // Node's fetch does not automatically attach a browser Origin header.
    // Model a same-origin browser submission for multipart integration tests.
    if (typeof FormData !== 'undefined' && options.body instanceof FormData && !headers.Origin) headers.Origin = BASE;
    if (this.cookie) headers.Cookie = this.cookie;
    if (this.csrf && options.csrf !== false) headers['X-CSRF-Token'] = this.csrf;
    if (options.form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      options.body = new URLSearchParams({ _csrf: this.csrf, ...options.form });
    }
    const response = await fetch(BASE + pathname, { ...options, headers, redirect: 'manual' });
    for (const raw of response.headers.getSetCookie()) {
      const pair = raw.split(';')[0];
      if (pair.startsWith('aza_session=')) this.cookie = pair;
    }
    const text = await response.text();
    if (text.includes('name="_csrf"')) {
      const match = text.match(/name="_csrf" value="([^"]+)"/);
      if (match) this.csrf = match[1];
    }
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: response.status, headers: response.headers, text, json, location: response.headers.get('location') };
  }
  get(p, o) { return this.request(p, { method: 'GET', ...o }); }
  post(p, form, o = {}) { return this.request(p, { method: 'POST', form, ...o }); }
  json(p, data, o = {}) {
    const payload = { ...data };
    if (p === '/api/admin/pos' && !payload.idempotency_key) {
      posTestKeyCounter++;
      payload.idempotency_key = `00000000-0000-4000-8000-${String(posTestKeyCounter).padStart(12, '0')}`;
    }
    return this.request(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), ...o });
  }
}

async function login(email, password) {
  const c = new Client();
  await c.get('/login');
  const r = await c.post('/login', { email, password, next: email.startsWith('admin') ? '/admin' : '/account' });
  assert.equal(r.status, 302, `login failed for ${email}: ${r.text.slice(0,100)}`);
  await c.get(email.startsWith('admin') ? '/admin' : '/account');
  return c;
}

function waitForServer() {
  return new Promise((resolve, reject) => {
    let tries = 0;
    const timer = setInterval(async () => {
      tries++;
      try {
        const r = await fetch(BASE + '/manifest.webmanifest');
        if (r.ok) { clearInterval(timer); resolve(); }
      } catch (_) {}
      if (tries > 60) { clearInterval(timer); reject(new Error('test server did not start')); }
    }, 250);
  });
}

async function run() {
  fs.rmSync(RUNTIME, { recursive: true, force: true });
  fs.mkdirSync(RUNTIME, { recursive: true });
  // Load modules backed by the shared SQLite singleton only after recreating the test DB directory.
  // Loading them before cleanup leaves an open handle to an unlinked database file.
  const { deliveryFee } = require('./commerce');
  const reports = require('./reports');
  const env = { ...process.env, DB_PATH, DATA_DIR: RUNTIME, UPLOAD_DIR: path.join(RUNTIME, 'uploads'), PORT: String(PORT), QR_SECRET: 'test-only-secret', NODE_ENV: 'test',
    SEED_DEMO: 'true', ADMIN_PASSWORD: 'test-admin-password-123', CUSTOMER_PASSWORD: 'test-customer-password-123', STAFF_PASSWORD: 'test-staff-password-123' };
  const seed = spawnSync(process.execPath, ['seed.js'], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(seed.status, 0, seed.stderr);
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stderr.on('data', d => process.stderr.write(d));
  await waitForServer();
  db = new Database(DB_PATH);

  const results = [];
  const test = (name, fn) => { fn(); results.push(name); console.log('PASS', name); };

  console.log('Running AZA MARKET integration tests...');
  const customer = await login('customer@example.com', env.CUSTOMER_PASSWORD);
  const admin = await login('admin@azamarket.ma', env.ADMIN_PASSWORD);
  const cashRegister = require('./cash-register.sqlite');

  const debtCustomer = db.prepare("SELECT id,balance FROM users WHERE email='customer@example.com'").get();
  const chargeAuditCount = db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action='customer.balance_charged'").get().c;
  db.exec("CREATE TRIGGER reject_customer_charge_audit BEFORE INSERT ON audit_log WHEN NEW.action='customer.balance_charged' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END;");
  const failedCustomerCharge = await admin.post(`/admin/customers/${debtCustomer.id}/charge`, { amount: 25 });
  db.exec('DROP TRIGGER reject_customer_charge_audit');
  test('customer balance charge rolls back when audit recording fails', () => {
    assert.equal(failedCustomerCharge.status, 500);
    assert.equal(db.prepare('SELECT balance FROM users WHERE id=?').get(debtCustomer.id).balance, debtCustomer.balance);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action='customer.balance_charged'").get().c, chargeAuditCount);
  });

  const supplierCountBeforeAuditFailure = db.prepare('SELECT COUNT(*) c FROM suppliers').get().c;
  db.exec("CREATE TRIGGER reject_supplier_create_audit BEFORE INSERT ON audit_log WHEN NEW.action='supplier.created' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END;");
  const failedSupplierCreate = await admin.post('/admin/suppliers', { name: 'مورد اختبار التدقيق' });
  db.exec('DROP TRIGGER reject_supplier_create_audit');
  test('supplier creation rolls back when audit recording fails', () => {
    assert.equal(failedSupplierCreate.status, 500);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM suppliers').get().c, supplierCountBeforeAuditFailure);
  });

  test('public storefront, catalog and PWA manifest', () => {});
  {
    const home = await new Client().get('/');
    assert.equal(home.status, 200); assert.match(home.text, /AZA MARKET/);
    const products = await new Client().get('/api/products?all=1');
    assert.equal(products.status, 200); assert.ok(products.json.length >= 30);
    const manifest = await new Client().get('/manifest.webmanifest');
    assert.equal(manifest.json.dir, 'rtl');
    const health = await new Client().get('/health');
    const ready = await new Client().get('/health/ready');
    assert.equal(health.status, 200); assert.equal(health.json.status, 'ok');
    assert.equal(ready.status, 200); assert.equal(ready.json.status, 'ready');
  }

  test('delivery fee formula and free pickup', () => {
    assert.equal(deliveryFee(100, 'delivery'), 10);
    assert.equal(deliveryFee(600, 'delivery'), 10);
    assert.equal(deliveryFee(601, 'delivery'), 20);
    assert.equal(deliveryFee(1200, 'delivery'), 20);
    assert.equal(deliveryFee(1800, 'delivery'), 30);
    assert.equal(deliveryFee(1800, 'pickup'), 0);
  });

  const p1 = db.prepare('SELECT * FROM products WHERE id=1').get();
  const ordersBeforePaymentCheck = db.prepare('SELECT COUNT(*) AS n FROM orders').get().n;
  const unsupported = await customer.json('/api/orders', { fulfillment: 'pickup', payment_method: 'card', items: [{ product_id: 1, quantity: 5 }] });
  test('storefront declines non-cash payment choices without creating an order', () => {
    assert.equal(unsupported.status, 400, unsupported.text);
    assert.match(unsupported.json.error, /الدفع نقداً فقط/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, ordersBeforePaymentCheck);
  });
  const created = await customer.json('/api/orders', { fulfillment: 'pickup', items: [{ product_id: 1, quantity: 5 }] });
  test('customer creates pickup order with zero delivery fee', () => {
    assert.equal(created.status, 201, created.text);
    assert.equal(created.json.delivery_fee, 0);
    assert.equal(created.json.total, p1.selling_price * 5);
    assert.deepEqual(db.prepare('SELECT payment_method,payment_status FROM orders WHERE id=?').get(created.json.id), { payment_method: 'cash', payment_status: 'unpaid' });
  });
  const orderId = created.json.id;
  test('new order does not reserve stock before confirmation', () => {
    const p = db.prepare('SELECT reserved FROM products WHERE id=1').get();
    assert.equal(p.reserved, p1.reserved);
    assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(orderId).status, 'NEW');
  });

  const confirmed = await admin.post(`/admin/orders/${orderId}/action`, { action: 'confirm' });
  test('admin confirmation reserves stock and issues signed QR', () => {
    assert.equal(confirmed.status, 302);
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
    assert.equal(order.status, 'CONFIRMED'); assert.ok(order.qr_token);
    assert.equal(db.prepare('SELECT reserved FROM products WHERE id=1').get().reserved, p1.reserved + 5);
    const payload = JSON.parse(Buffer.from(order.qr_token.split('.')[0], 'base64url').toString('utf8'));
    assert.equal(payload.oid, orderId);
    assert.doesNotMatch(order.qr_token, /customer@example|0612345678|0623456789|النخيل/);
  });

  const token = db.prepare('SELECT qr_token FROM orders WHERE id=?').get(orderId).qr_token;
  const badScan = await admin.json('/api/admin/scan', { token: 'tampered.token' });
  const goodScan = await admin.json('/api/admin/scan', { token });
  test('QR validation rejects tampering and retrieves confirmed order', () => {
    assert.equal(badScan.status, 400); assert.equal(goodScan.status, 200);
    assert.equal(goodScan.json.order_number, created.json.order_number);
  });

  const orderItems = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(orderId);
  const pickingForm = {};
  orderItems.forEach((item, i) => {
    pickingForm[`rows[${i}][id]`] = item.id;
    pickingForm[`rows[${i}][actual]`] = item.quantity_ordered - 1;
    pickingForm[`rows[${i}][missing_reason]`] = 'الوزن الفعلي أقل من التقديري';
  });
  const picked = await admin.post(`/admin/picking/${orderId}`, pickingForm);
  const customerOrderAfterWeighing = await customer.get(`/account/orders/${orderId}`);
  const readyBeforeApproval = await admin.post(`/admin/orders/${orderId}/action`, { action: 'ready' });
  const orderAfterBlockedReady = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
  const approval = await customer.post(`/account/orders/${orderId}/final-price`, { decision: 'approve' });
  const approvedOrderBeforeReady = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
  const ready = await admin.post(`/admin/orders/${orderId}/action`, { action: 'ready' });
  test('changed weighed total requires customer approval before ready', () => {
    assert.equal(picked.status, 302);
    assert.equal(customerOrderAfterWeighing.status, 200);
    assert.match(customerOrderAfterWeighing.text, /موافقتك مطلوبة على الثمن بعد الوزن/);
    assert.equal(readyBeforeApproval.status, 302);
    assert.equal(orderAfterBlockedReady.status, 'PREPARING');
    assert.equal(orderAfterBlockedReady.customer_approval_status, 'pending');
    assert.equal(orderAfterBlockedReady.total, p1.selling_price * 4);
    assert.equal(approval.status, 302);
    assert.equal(approvedOrderBeforeReady.customer_approval_status, 'approved');
    assert.ok(approvedOrderBeforeReady.customer_approved_at);
    assert.equal(ready.status, 302);
    assert.equal(approvedOrderBeforeReady.status, 'PREPARING');
    assert.equal(db.prepare('SELECT COUNT(*) c FROM order_items WHERE order_id=? AND reviewed=0').get(orderId).c, 0);
    assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(orderId).status, 'READY_FOR_PICKUP');
    assert.ok(db.prepare("SELECT COUNT(*) c FROM notifications WHERE order_id=? AND title LIKE '%جاهز%'").get(orderId).c >= 1);
  });

  const handoverCashSession = cashRegister.openSession({ openingCash: 0 });
  const handover = await admin.json('/api/admin/scan/confirm', { token });
  test('QR handover deducts actual stock and creates sale exactly once', () => {
    assert.equal(handover.status, 200, handover.text);
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
    assert.equal(order.status, 'DELIVERED'); assert.equal(order.payment_status, 'paid'); assert.ok(order.handover_confirmed_at);
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=1').get().stock, p1.stock - 4);
    assert.equal(db.prepare('SELECT reserved FROM products WHERE id=1').get().reserved, p1.reserved);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM sales WHERE order_id=?').get(orderId).c, 1);
  });
  const duplicate = await admin.json('/api/admin/scan/confirm', { token });
  test('duplicate delivery confirmation is prevented', () => { assert.equal(duplicate.status, 409); });
  cashRegister.closeSession({ sessionId: handoverCashSession.id, countedCash: cashRegister.getOpenSession().expected_cash });

  const delivery = await customer.json('/api/orders', { fulfillment: 'delivery', address: 'مراكش، حي النخيل', items: [{ product_id: 1, quantity: 10 }] });
  test('delivery fee is charged only when delivery is selected', () => {
    assert.equal(delivery.status, 201); assert.equal(delivery.json.subtotal, 120); assert.equal(delivery.json.delivery_fee, 10); assert.equal(delivery.json.total, 130);
    assert.deepEqual(db.prepare('SELECT payment_method,payment_status FROM orders WHERE id=?').get(delivery.json.id), { payment_method: 'cash', payment_status: 'unpaid' });
  });
  await admin.post(`/admin/orders/${delivery.json.id}/action`, { action: 'confirm' });
  const beforeCancel = db.prepare('SELECT reserved FROM products WHERE id=1').get().reserved;
  await admin.post(`/admin/orders/${delivery.json.id}/action`, { action: 'cancel' });
  test('cancellation releases reserved stock', () => {
    assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(delivery.json.id).status, 'CANCELLED');
    assert.equal(db.prepare('SELECT reserved FROM products WHERE id=1').get().reserved, beforeCancel - 10);
  });

  const reservedBeforeRejectedOrder = db.prepare('SELECT reserved FROM products WHERE id=1').get().reserved;
  const rejectedOrder = await customer.json('/api/orders', { fulfillment: 'pickup', items: [{ product_id: 1, quantity: 2 }] });
  await admin.post(`/admin/orders/${rejectedOrder.json.id}/action`, { action: 'confirm' });
  const rejectedItem = db.prepare('SELECT * FROM order_items WHERE order_id=?').get(rejectedOrder.json.id);
  await admin.post(`/admin/picking/${rejectedOrder.json.id}`, {
    'rows[0][id]': rejectedItem.id, 'rows[0][actual]': 1, 'rows[0][missing_reason]': 'تغير الوزن'
  });
  const rejectedResponse = await customer.post(`/account/orders/${rejectedOrder.json.id}/final-price`, { decision: 'reject' });
  test('customer rejection cancels order and releases reserved stock', () => {
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(rejectedOrder.json.id);
    assert.equal(rejectedResponse.status, 302);
    assert.equal(order.status, 'CANCELLED');
    assert.equal(order.customer_approval_status, 'rejected');
    assert.equal(db.prepare('SELECT reserved FROM products WHERE id=1').get().reserved, reservedBeforeRejectedOrder);
  });

  const reservationRevisionOrder = await customer.json('/api/orders', { fulfillment: 'pickup', items: [{ product_id: 1, quantity: 2 }] });
  await admin.post(`/admin/orders/${reservationRevisionOrder.json.id}/action`, { action: 'confirm' });
  const reservationRevisionItem = db.prepare('SELECT * FROM order_items WHERE order_id=?').get(reservationRevisionOrder.json.id);
  await admin.post(`/admin/picking/${reservationRevisionOrder.json.id}`, {
    'rows[0][id]': reservationRevisionItem.id, 'rows[0][actual]': 1, 'rows[0][missing_reason]': 'مراجعة أولية'
  });
  const reservationMovementCount = db.prepare("SELECT COUNT(*) c FROM stock_movements WHERE reference_type='order' AND reference_id=? AND type='reservation'").get(reservationRevisionOrder.json.id).c;
  await admin.post(`/admin/picking/${reservationRevisionOrder.json.id}`, {
    'rows[0][id]': reservationRevisionItem.id, 'rows[0][actual]': 2, 'rows[0][missing_reason]': ''
  });
  test('increasing a previously reduced picked quantity records the added stock reservation', () => {
    const movement = db.prepare("SELECT * FROM stock_movements WHERE reference_type='order' AND reference_id=? AND type='reservation' ORDER BY id DESC LIMIT 1").get(reservationRevisionOrder.json.id);
    assert.equal(movement.quantity, 1);
    assert.equal(movement.reserved_after, db.prepare('SELECT reserved FROM products WHERE id=1').get().reserved);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM stock_movements WHERE reference_type='order' AND reference_id=? AND type='reservation'").get(reservationRevisionOrder.json.id).c, reservationMovementCount + 1);
  });
  await admin.post(`/admin/orders/${reservationRevisionOrder.json.id}/action`, { action: 'cancel' });

  const availableBeforeReservation = db.prepare('SELECT stock-reserved AS available FROM products WHERE id=1').get().available;
  const reservedOrder = await customer.json('/api/orders', { fulfillment: 'pickup', items: [{ product_id: 1, quantity: 5 }] });
  await admin.post(`/admin/orders/${reservedOrder.json.id}/action`, { action: 'confirm' });
  const posCashSession = cashRegister.openSession({ openingCash: 0 });
  const reservedPos = await admin.json('/api/admin/pos', { items: [{ product_id: 1, quantity: 41 }], paid: 1000, discount: 0 });
  const duplicateReservedPos = await admin.json('/api/admin/pos', { items: [{ product_id: 1, quantity: 21 }, { product_id: 1, quantity: 20 }], paid: 1000, discount: 0 });
  test('POS cannot sell stock reserved for an online order', () => {
    assert.equal(reservedPos.status, 409, reservedPos.text);
    assert.equal(duplicateReservedPos.status, 409, duplicateReservedPos.text);
    const product = db.prepare('SELECT stock,reserved FROM products WHERE id=1').get();
    assert.equal(product.stock - product.reserved, availableBeforeReservation - 5);
  });

  const oversell = await customer.json('/api/orders', { fulfillment: 'pickup', items: [{ product_id: 1, quantity: 999 }] });
  test('overselling is rejected', () => { assert.equal(oversell.status, 409); });

  const p2 = db.prepare('SELECT * FROM products WHERE id=2').get();
  const pos = await admin.json('/api/admin/pos', { items: [{ product_id: 2, quantity: 2 }], paid: 100, discount: 0 });
  test('POS cash sale calculates total, payment and change', () => {
    assert.equal(pos.status, 201, pos.text); assert.equal(pos.json.total, p2.selling_price * 2); assert.equal(pos.json.change, 100 - pos.json.total);
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=2').get().stock, p2.stock - 2);
  });

  const retryKey = '11111111-1111-4111-8111-111111111111';
  const stockBeforePosRetry = db.prepare('SELECT stock FROM products WHERE id=2').get().stock;
  const salesBeforePosRetry = db.prepare('SELECT COUNT(*) c FROM sales').get().c;
  const firstRetryableSale = await admin.json('/api/admin/pos', {
    items: [{ product_id: 2, quantity: 1 }], paid: 100, discount: 0, idempotency_key: retryKey
  });
  const repeatedRetryableSale = await admin.json('/api/admin/pos', {
    items: [{ product_id: 2, quantity: 1 }], paid: 100, discount: 0, idempotency_key: retryKey
  });
  const changedPayloadRetry = await admin.json('/api/admin/pos', {
    items: [{ product_id: 2, quantity: 2 }], paid: 100, discount: 0, idempotency_key: retryKey
  });
  test('POS retries return the original sale without a second stock deduction', () => {
    assert.equal(firstRetryableSale.status, 201, firstRetryableSale.text);
    assert.equal(repeatedRetryableSale.status, 200, repeatedRetryableSale.text);
    assert.equal(repeatedRetryableSale.json.id, firstRetryableSale.json.id);
    assert.equal(repeatedRetryableSale.json.replayed, true);
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=2').get().stock, stockBeforePosRetry - 1);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM sales').get().c, salesBeforePosRetry + 1);
  });
  test('POS rejects reuse of an idempotency key with a different payload', () => {
    assert.equal(changedPayloadRetry.status, 409);
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=2').get().stock, stockBeforePosRetry - 1);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM sales').get().c, salesBeforePosRetry + 1);
  });
  const stockBeforeInvalidDiscount = db.prepare('SELECT stock FROM products WHERE id=2').get().stock;
  const invalidDiscountSale = await admin.json('/api/admin/pos', { items: [{ product_id: 2, quantity: 1 }], paid: 100, discount: 'not-a-number' });
  test('POS rejects non-numeric discounts without changing stock', () => {
    assert.equal(invalidDiscountSale.status, 400);
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=2').get().stock, stockBeforeInvalidDiscount);
  });
  const stockBeforeAuditFailure = db.prepare('SELECT stock FROM products WHERE id=2').get().stock;
  const salesBeforeAuditFailure = db.prepare('SELECT COUNT(*) c FROM sales').get().c;
  db.exec("CREATE TRIGGER reject_sale_audit BEFORE INSERT ON audit_log WHEN NEW.action='sale.created' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END;");
  const failedAuditSale = await admin.json('/api/admin/pos', { items: [{ product_id: 2, quantity: 1 }], paid: 100, discount: 0 });
  db.exec('DROP TRIGGER reject_sale_audit');
  test('POS sale and stock roll back when audit recording fails', () => {
    assert.equal(failedAuditSale.status, 400);
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=2').get().stock, stockBeforeAuditFailure);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM sales').get().c, salesBeforeAuditFailure);
  });
  const beforeReturn = db.prepare('SELECT stock FROM products WHERE id=2').get().stock;
  db.exec("CREATE TRIGGER reject_return_audit BEFORE INSERT ON audit_log WHEN NEW.action='sale.returned' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END;");
  const failedAuditReturn = await admin.post(`/admin/sales/${pos.json.id}/return`, { product_id: 2, quantity: 1, reason: 'اختبار فشل التدقيق', restock: '1' });
  db.exec('DROP TRIGGER reject_return_audit');
  test('sale return and restock roll back when audit recording fails', () => {
    assert.equal(failedAuditReturn.status, 302);
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=2').get().stock, beforeReturn);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM sale_returns WHERE sale_id=?').get(pos.json.id).c, 0);
  });
  const invalidReturn = await admin.post(`/admin/sales/${pos.json.id}/return`, { product_id: 2, quantity: 'Infinity', reason: 'اختبار قيمة غير صالحة', restock: '1' });
  test('returns reject non-finite quantities without restoring stock', () => {
    assert.equal(invalidReturn.status, 302);
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=2').get().stock, beforeReturn);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM sale_returns WHERE sale_id=?').get(pos.json.id).c, 0);
  });
  const returned = await admin.post(`/admin/sales/${pos.json.id}/return`, { product_id: 2, quantity: 1, reason: 'اختبار', restock: '1' });
  test('returns restore stock and record correction', () => {
    assert.equal(returned.status, 302);
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=2').get().stock, beforeReturn + 1);
    assert.equal(db.prepare('SELECT status FROM sales WHERE id=?').get(pos.json.id).status, 'partial_return');
  });
  const nonRestockedReturn = await admin.post(`/admin/sales/${pos.json.id}/return`, { product_id: 2, quantity: 1, reason: 'سلعة تالفة لا تصلح للمخزون', restock: '0' });
  test('non-restocked returns retain COGS and do not increase inventory', () => {
    assert.equal(nonRestockedReturn.status, 302);
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=2').get().stock, beforeReturn + 1);
    const row = db.prepare('SELECT cost_amount,restock FROM sale_returns WHERE sale_id=? ORDER BY id DESC LIMIT 1').get(pos.json.id);
    assert.equal(row.cost_amount, p2.purchase_price);
    assert.equal(row.restock, 0);
  });

  const discountOnReturn = Math.round((p2.selling_price / 2 + Number.EPSILON) * 100) / 100;
  const discountedPos = await admin.json('/api/admin/pos', {
    items: [{ product_id: 2, quantity: 1 }], paid: p2.selling_price, discount: discountOnReturn, payment_method: 'card'
  });
  const discountedReturn = await admin.post(`/admin/sales/${discountedPos.json.id}/return`, {
    product_id: 2, quantity: 1, reason: 'اختبار رد تخفيض البيع', restock: '1', refund_method: 'cash'
  });
  test('discounted POS returns refund the discounted product amount, not the list price', () => {
    assert.equal(discountedPos.status, 201, discountedPos.text);
    assert.equal(discountedReturn.status, 302);
    const row = db.prepare('SELECT amount,refund_method FROM sale_returns WHERE sale_id=?').get(discountedPos.json.id);
    assert.equal(row.amount, discountedPos.json.total);
    assert.equal(row.refund_method, 'cash');
    assert.equal(db.prepare('SELECT status FROM sales WHERE id=?').get(discountedPos.json.id).status, 'returned');
  });

  db.prepare('UPDATE products SET selling_price=1 WHERE id=?').run(2);
  const roundingSale = await admin.json('/api/admin/pos', { items: [{ product_id: 2, quantity: 1 }], paid: 1, discount: 0.5, payment_method: 'card' });
  let roundingRefundTotal = 0;
  for (let i = 0; i < 100; i++) {
    const partial = await admin.post(`/admin/sales/${roundingSale.json.id}/return`, { product_id: 2, quantity: 0.01, reason: 'اختبار تقريب الإرجاع الجزئي', restock: '0', refund_method: 'cash' });
    if (partial.status !== 302) throw new Error('Partial return failed: ' + partial.status + ' ' + partial.text);
    roundingRefundTotal += db.prepare('SELECT amount FROM sale_returns WHERE sale_id=? ORDER BY id DESC LIMIT 1').get(roundingSale.json.id).amount;
  }
  test('many small partial returns never exceed the discounted sale line total', () => {
    assert.equal(Math.round((roundingRefundTotal + Number.EPSILON) * 100) / 100, 0.5);
    assert.equal(db.prepare('SELECT status FROM sales WHERE id=?').get(roundingSale.json.id).status, 'returned');
  });
  cashRegister.closeSession({ sessionId: posCashSession.id, countedCash: cashRegister.getOpenSession().expected_cash });
  const posWithoutShift = await admin.json('/api/admin/pos', { items: [{ product_id: 2, quantity: 1 }], paid: 10, discount: 0 });
  const returnCountBeforeNoShift = db.prepare('SELECT COUNT(*) c FROM sale_returns WHERE sale_id=?').get(pos.json.id).c;
  const returnWithoutShift = await admin.post('/admin/sales/' + pos.json.id + '/return', { product_id: 2, quantity: 1, reason: 'بدون وردية', restock: '1' });
  test('SQLite POS sales and returns are blocked without an open cash shift', () => {
    assert.equal(posWithoutShift.status, 409);
    assert.equal(returnWithoutShift.status, 302, 'HTML return route redirects with a cash-shift error');
    assert.equal(db.prepare('SELECT COUNT(*) c FROM sale_returns WHERE sale_id=?').get(pos.json.id).c, returnCountBeforeNoShift);
  });

  test('financial report reconciles sales, returns, cost and expenses', () => {
    const anchor = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now()-86400000).toISOString().slice(0,10);
    const priorSale = db.prepare("INSERT INTO sales (receipt_number,subtotal,total,paid,cost_total,gross_profit,created_at) VALUES ('RETURN-PRIOR-DAY',7,7,7,3,4,?)").run(yesterday+' 12:00:00');
    db.prepare("INSERT INTO sale_returns (sale_id,product_id,quantity,amount,cost_amount,refund_method,reason,created_at) VALUES (?,?,1,7,3,'bank','report return date test',datetime('now'))").run(priorSale.lastInsertRowid,3);
    const report = reports.report('day', anchor);
    const returnedOnlyProductName = db.prepare('SELECT name_ar FROM products WHERE id=3').get().name_ar;
    assert.ok(report.topProducts.some(row => row.name_snapshot === returnedOnlyProductName), 'a return from an earlier-period sale keeps its product name in the current report');
    const expected = db.prepare(`SELECT
      COALESCE((SELECT SUM(total) FROM sales WHERE date(created_at)=date(?)),0) AS sales,
      COALESCE((SELECT SUM(cost_total) FROM sales WHERE date(created_at)=date(?)),0) AS cogs,
      COALESCE((SELECT SUM(r.amount) FROM sale_returns r WHERE date(r.created_at)=date(?)),0) AS returns,
      COALESCE((SELECT SUM(CASE WHEN r.restock=1 THEN r.cost_amount ELSE 0 END) FROM sale_returns r WHERE date(r.created_at)=date(?)),0) AS returned_cost,
      COALESCE((SELECT SUM(amount) FROM expenses WHERE date(expense_date)=date(?)),0) AS expenses
    `).get(anchor, anchor, anchor, anchor, anchor);
    assert.equal(report.summary.revenue, expected.sales - expected.returns, JSON.stringify({ summary: report.summary, expected, range: { start: report.start, end: report.end }, reportDatabase: require('./database').db.prepare('PRAGMA database_list').all(), reportSales: require('./database').db.prepare('SELECT COUNT(*) AS count FROM sales').get(), testSales: db.prepare('SELECT COUNT(*) AS count FROM sales').get() }));
    assert.equal(report.summary.cogs, expected.cogs - expected.returned_cost);
    assert.equal(report.summary.gross_profit, (expected.sales - expected.returns) - (expected.cogs - expected.returned_cost));
    assert.equal(report.summary.expenses, expected.expenses);
    assert.equal(report.summary.net_profit, report.summary.gross_profit - expected.expenses);
    const daily = report.daily.reduce((sum, row) => ({ revenue: sum.revenue + row.revenue, profit: sum.profit + row.profit }), { revenue: 0, profit: 0 });
    assert.equal(daily.revenue, report.summary.revenue);
    assert.equal(daily.profit, report.summary.gross_profit);
    const cashExpected = db.prepare(`SELECT
      COALESCE((SELECT SUM(paid-change_amount) FROM sales WHERE payment_method='cash' AND date(created_at)=date(?)),0)
      + COALESCE((SELECT SUM(amount) FROM customer_payments WHERE method='cash' AND date(created_at)=date(?)),0)
      - COALESCE((SELECT SUM(amount) FROM sale_returns WHERE refund_method='cash' AND date(created_at)=date(?)),0)
      - COALESCE((SELECT SUM(amount) FROM supplier_payments WHERE method='cash' AND date(created_at)=date(?)),0)
      - COALESCE((SELECT SUM(amount) FROM expenses WHERE payment_method='cash' AND date(expense_date)=date(?)),0)
      + COALESCE((SELECT SUM(amount) FROM cash_movements WHERE direction='in' AND date(created_at)=date(?)),0)
      - COALESCE((SELECT SUM(amount) FROM cash_movements WHERE direction='out' AND date(created_at)=date(?)),0) AS net
    `).get(anchor,anchor,anchor,anchor,anchor,anchor,anchor).net;
    assert.equal(report.cashFlow.net_cash_movement, Math.round(cashExpected*100)/100);
    const overlappingSessions = db.prepare("SELECT id FROM cash_sessions WHERE datetime(opened_at)<=datetime(?) AND (closed_at IS NULL OR datetime(closed_at)>=datetime(?)) ORDER BY opened_at DESC LIMIT 50").all(report.end, report.start);
    assert.deepEqual(report.cashSessions.map(session => session.id), overlappingSessions.map(session => session.id));
    assert.ok(report.cashSessions.every(session => ['open','closed'].includes(session.status)));
    const collected = db.prepare("SELECT COALESCE(SUM(paid-change_amount),0) AS total FROM sales WHERE date(created_at)=date(?)").get(anchor).total;
    assert.equal(report.paymentMethods.reduce((sum,p)=>sum+p.collected,0), Math.round(collected*100)/100);
  });

  const cashCustomerId = db.prepare("SELECT id FROM users WHERE email='customer@example.com'").get().id;
  const cashSupplierId = db.prepare('SELECT id FROM suppliers ORDER BY id LIMIT 1').get().id;
  const cashProductId = db.prepare('SELECT id FROM products WHERE id=2').get().id;
  const cashSession = cashRegister.openSession({ openingCash: 100 });
  db.prepare("INSERT INTO sales (receipt_number,subtotal,total,paid,change_amount,payment_method) VALUES ('CASH-TEST-1',50,50,50,0,'cash')").run();
  db.prepare("INSERT INTO sales (receipt_number,subtotal,total,paid,change_amount,payment_method) VALUES ('CASH-TEST-2',90,90,90,0,'card')").run();
  const cashSaleId = db.prepare("SELECT id FROM sales WHERE receipt_number='CASH-TEST-1'").get().id;
  db.prepare("INSERT INTO sale_returns (sale_id,product_id,quantity,amount,cost_amount,refund_method,reason) VALUES (?,?,1,5,2,'cash','cash register test')").run(cashSaleId,cashProductId);
  db.prepare("INSERT INTO customer_payments (customer_id,amount,method,note) VALUES (?,10,'cash','cash register test')").run(cashCustomerId);
  db.prepare("INSERT INTO supplier_payments (supplier_id,amount,method,note) VALUES (?,20,'cash','cash register test')").run(cashSupplierId);
  db.prepare("INSERT INTO expenses (title,amount,category,payment_method) VALUES ('cash test expense',3,'other','cash')").run();
  db.prepare("INSERT INTO expenses (title,amount,category,payment_method) VALUES ('bank test expense',8,'other','bank')").run();
  cashRegister.recordMovement({ sessionId:cashSession.id,direction:'in',amount:7,reason:'اختبار إيداع' });
  cashRegister.recordMovement({ sessionId:cashSession.id,direction:'out',amount:2,reason:'اختبار سحب' });
  test('SQLite cash register reconciles cash inflows outflows and excludes non-cash transactions', () => {
    const open = cashRegister.getOpenSession();
    assert.equal(open.cash_sales,50);
    assert.equal(open.cash_refunds,5);
    assert.equal(open.customer_payments,10);
    assert.equal(open.supplier_payments,20);
    assert.equal(open.cash_expenses,3);
    assert.equal(open.cash_in,7);
    assert.equal(open.cash_out,2);
    assert.equal(open.expected_cash,137);
  });
  const closedCashSession = cashRegister.closeSession({ sessionId:cashSession.id,countedCash:136 });
  test('SQLite cash register closes with a counted cash variance and prevents a second close', () => {
    assert.equal(closedCashSession.expected_cash,137);
    assert.equal(closedCashSession.variance,-1);
    assert.throws(() => cashRegister.closeSession({ sessionId:cashSession.id,countedCash:137 }), error => error.status===409);
  });
  const cashPage = await admin.get('/admin/cash');
  test('SQLite cash register page is available to cash-permitted staff', () => {
    assert.equal(cashPage.status,200,cashPage.text.slice(0,300));
    assert.match(cashPage.text,/سجل الورديات السابقة/);
  });

  const customerCashPaymentsBefore = db.prepare('SELECT COUNT(*) c FROM customer_payments').get().c;
  const supplierCashPaymentsBefore = db.prepare('SELECT COUNT(*) c FROM supplier_payments').get().c;
  const cashExpensesBefore = db.prepare("SELECT COUNT(*) c FROM expenses WHERE payment_method='cash'").get().c;
  const noShiftCustomerPayment = await admin.post('/admin/customers/' + cashCustomerId + '/payment', { amount: 1, method: 'cash', note: 'بدون وردية' });
  db.prepare('UPDATE suppliers SET balance=balance+10 WHERE id=?').run(cashSupplierId);
  const noShiftSupplierPayment = await admin.post('/admin/suppliers/' + cashSupplierId + '/payment', { amount: 1, method: 'cash', note: 'بدون وردية' });
  const noShiftCashExpense = await admin.post('/admin/expenses', { title: 'مصروف بلا وردية', amount: 1, payment_method: 'cash' });
  const noShiftCashPurchase = await admin.post('/admin/purchases', { supplier_id: cashSupplierId, reference: 'NO-CASH-SHIFT', paid: 1, paid_method: 'cash', 'items[0][product_id]': 3, 'items[0][quantity]': 1, 'items[0][unit_cost]': 5 });
  test('SQLite cash payments, supplier settlements, expenses and purchases are blocked without a shift', () => {
    assert.equal(noShiftCustomerPayment.status, 409);
    assert.equal(noShiftSupplierPayment.status, 302);
    assert.equal(noShiftCashExpense.status, 409);
    assert.equal(noShiftCashPurchase.status, 302);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM customer_payments').get().c, customerCashPaymentsBefore);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM supplier_payments').get().c, supplierCashPaymentsBefore);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM expenses WHERE payment_method='cash'").get().c, cashExpensesBefore);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM purchases WHERE reference='NO-CASH-SHIFT'").get().c, 0);
  });
  const financialCashSession = cashRegister.openSession({ openingCash: 0 });

  const p3 = db.prepare('SELECT * FROM products WHERE id=3').get();
  const supplierBefore = db.prepare('SELECT balance FROM suppliers WHERE id=1').get().balance;
  db.exec("CREATE TRIGGER reject_purchase_audit BEFORE INSERT ON audit_log WHEN NEW.action='purchase.received' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END;");
  const failedAuditPurchase = await admin.post('/admin/purchases', { supplier_id: 1, reference: 'TEST-PUR-1', paid: 0, notes: 'test', 'items[0][product_id]': 3, 'items[0][quantity]': 5, 'items[0][unit_cost]': 15 });
  db.exec('DROP TRIGGER reject_purchase_audit');
  test('purchase stock and supplier balance roll back when audit recording fails', () => {
    assert.equal(failedAuditPurchase.status, 302);
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=3').get().stock, p3.stock);
    assert.equal(db.prepare('SELECT balance FROM suppliers WHERE id=1').get().balance, supplierBefore);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM purchases WHERE reference='TEST-PUR-1'").get().c, 0);
  });
  const invalidPurchase = await admin.post('/admin/purchases', { supplier_id: 1, reference: 'TEST-PUR-INVALID', paid: 0, notes: 'test', 'items[0][product_id]': 3, 'items[0][quantity]': 'Infinity', 'items[0][unit_cost]': 15 });
  test('purchases reject non-finite quantities without changing stock or supplier balance', () => {
    assert.equal(invalidPurchase.status, 302);
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=3').get().stock, p3.stock);
    assert.equal(db.prepare('SELECT balance FROM suppliers WHERE id=1').get().balance, supplierBefore);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM purchases WHERE reference='TEST-PUR-INVALID'").get().c, 0);
  });
  const overpaidPurchase = await admin.post('/admin/purchases', { supplier_id: 1, reference: 'TEST-PUR-OVERPAID', paid: 76, paid_method: 'cash', notes: 'test', 'items[0][product_id]': 3, 'items[0][quantity]': 5, 'items[0][unit_cost]': 15 });
  test('purchase receiving rejects upfront payments above the purchase total', () => {
    assert.equal(overpaidPurchase.status, 302);
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=3').get().stock, p3.stock);
    assert.equal(db.prepare('SELECT balance FROM suppliers WHERE id=1').get().balance, supplierBefore);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM purchases WHERE reference='TEST-PUR-OVERPAID'").get().c, 0);
  });
  const purchase = await admin.post('/admin/purchases', { supplier_id: 1, reference: 'TEST-PUR-1', paid: 30, paid_method: 'cash', notes: 'test', 'items[0][product_id]': 3, 'items[0][quantity]': 5, 'items[0][unit_cost]': 15 });
  test('purchase receiving updates stock, cost and supplier balance', () => {
    assert.equal(purchase.status, 302);
    const p = db.prepare('SELECT * FROM products WHERE id=3').get();
    assert.equal(p.stock, p3.stock + 5); assert.equal(p.purchase_price, Math.round(((p3.stock * p3.purchase_price + 75) / (p3.stock + 5) + Number.EPSILON) * 100) / 100);
    assert.equal(db.prepare('SELECT balance FROM suppliers WHERE id=1').get().balance, supplierBefore + 45);
    const initialPayment = db.prepare("SELECT amount,method FROM supplier_payments WHERE note LIKE 'أداء عند استلام المشتريات:%' ORDER BY id DESC LIMIT 1").get();
    assert.equal(initialPayment.amount,30); assert.equal(initialPayment.method,'cash');
  });

  const supplierBeforeExcessPayment = db.prepare('SELECT balance FROM suppliers WHERE id=1').get().balance;
  const supplierPaymentsBeforeExcess = db.prepare('SELECT COUNT(*) c FROM supplier_payments WHERE supplier_id=1').get().c;
  const excessiveSupplierPayment = await admin.post('/admin/suppliers/1/payment', { amount: supplierBeforeExcessPayment + 1, method:'cash', note:'اختبار أداء زائد' });
  test('supplier payments cannot exceed the outstanding balance', () => {
    assert.equal(excessiveSupplierPayment.status, 302);
    assert.equal(db.prepare('SELECT balance FROM suppliers WHERE id=1').get().balance, supplierBeforeExcessPayment);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM supplier_payments WHERE supplier_id=1').get().c, supplierPaymentsBeforeExcess);
  });

  const cardSale = await admin.json('/api/admin/pos', { items:[{ product_id:3,quantity:1 }], paid:p3.selling_price, discount:0, payment_method:'card' });
  const bankCustomerPayment = await admin.post(`/admin/customers/${debtCustomer.id}/payment`, { amount:1, method:'bank', note:'اختبار تحويل بنكي' });
  const bankSupplierPayment = await admin.post('/admin/suppliers/1/payment', { amount:1, method:'bank', note:'اختبار تحويل بنكي' });
  const bankExpense = await admin.post('/admin/expenses', { title:'مصروف بنكي للاختبار', amount:8, category:'other', payment_method:'bank', expense_date:new Date().toISOString().slice(0,10) });
  test('SQLite POS and financial forms preserve non-cash payment methods', () => {
    assert.equal(cardSale.status,201,cardSale.text);
    assert.equal(db.prepare('SELECT payment_method FROM sales WHERE id=?').get(cardSale.json.id).payment_method,'card');
    assert.equal(bankCustomerPayment.status,302);
    assert.equal(db.prepare("SELECT method FROM customer_payments WHERE note='اختبار تحويل بنكي' ORDER BY id DESC LIMIT 1").get().method,'bank');
    assert.equal(bankSupplierPayment.status,302);
    assert.equal(db.prepare("SELECT method FROM supplier_payments WHERE note='اختبار تحويل بنكي' ORDER BY id DESC LIMIT 1").get().method,'bank');
    assert.equal(bankExpense.status,302);
    assert.equal(db.prepare("SELECT payment_method FROM expenses WHERE title='مصروف بنكي للاختبار' ORDER BY id DESC LIMIT 1").get().payment_method,'bank');
  });
  cashRegister.closeSession({ sessionId: financialCashSession.id, countedCash: 0 });

  const unique = Date.now();
  const register = new Client();
  await register.get('/register');
  const registered = await register.post('/register', { name: 'عميل اختبار', email: `test${unique}@example.com`, phone: '0655555555', password: 'Test@1234567', address: 'مراكش' });
  await register.get('/account');
  test('customer registration creates account and session', () => {
    assert.equal(registered.status, 302); assert.equal(registered.location, '/account');
    assert.ok(db.prepare('SELECT id FROM users WHERE email=?').get(`test${unique}@example.com`));
  });
  const passwordChanged = await register.post('/account/password', { current_password: 'Test@1234567', new_password: 'NewTest@12345' });
  test('password change invalidates other sessions and updates credentials', () => {
    assert.equal(passwordChanged.status, 302);
    const row = db.prepare('SELECT password_hash FROM users WHERE email=?').get(`test${unique}@example.com`);
    assert.ok(require('./auth').verifyPassword('NewTest@12345', row.password_hash));
  });

  const form = new FormData();
  Object.entries({ sku: `TEST-${unique}`, barcode: `99${unique}`, name_ar: 'منتج اختبار', name_fr: 'Test product', category_id: 1, purchase_price: 2, selling_price: 3, stock: 10, unit: 'piece', low_stock_threshold: 2, active: 1 }).forEach(([k,v]) => form.append(k, String(v)));
  const productCreated = await admin.request('/admin/products', { method: 'POST', body: form });
  const testProduct = db.prepare('SELECT * FROM products WHERE sku=?').get(`TEST-${unique}`);
  const archived = await admin.post(`/admin/products/${testProduct.id}/archive`, {});
  test('admin product creation and archival', () => {
    assert.equal(productCreated.status, 302); assert.ok(testProduct); assert.equal(archived.status, 302);
    assert.equal(db.prepare('SELECT active FROM products WHERE id=?').get(testProduct.id).active, 0);
  });

  const forbiddenCustomer = await customer.get('/admin');
  const forbiddenBackup = await customer.get('/admin/backups');
  const anonymousClient = new Client();
  await anonymousClient.get('/login');
  const anonymous = await anonymousClient.json('/api/orders', { fulfillment: 'pickup', items: [{ product_id: 1, quantity: 1 }] });
  const unsignedMultipart = new FormData(); unsignedMultipart.append('field', 'value');
  const multipartLogout = await customer.request('/logout', { method: 'POST', body: unsignedMultipart, csrf: false });
  test('role separation, authentication and multipart CSRF are enforced', () => {
    assert.equal(forbiddenCustomer.status, 403); assert.equal(forbiddenBackup.status, 403); assert.equal(anonymous.status, 302);
    assert.equal(multipartLogout.status, 403);
  });

  const report = await admin.get('/admin/reports?period=week');
  const backup = await admin.post('/admin/backups', {});
  test('reports render and database backup is created', () => {
    assert.equal(report.status, 200, report.text.slice(0,100)); assert.equal(backup.status, 302);
    assert.ok(fs.readdirSync(path.join(RUNTIME, 'backups')).some(f => f.endsWith('.db')));
  });

  console.log(`\n${results.length} integration tests passed.`);
}

run().catch(error => { console.error('\nTEST FAILED:', error); process.exitCode = 1; }).finally(async () => {
  try { db?.close(); } catch (_) {}
  if (server && server.exitCode === null) {
    server.kill('SIGTERM');
    await Promise.race([once(server, 'exit'), new Promise(resolve => setTimeout(resolve, 2000))]);
    if (server.exitCode === null) server.kill('SIGKILL');
  }
  setTimeout(() => fs.rmSync(RUNTIME, { recursive: true, force: true }), 100);
});
