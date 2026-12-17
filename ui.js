'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { once } = require('events');
const { chromium } = require('playwright');
const QRCode = require('qrcode');
const Database = require('better-sqlite3');

const ROOT = __dirname;
const RUNTIME = path.join(__dirname, 'ui-runtime');
const DB_PATH = path.join(RUNTIME, 'ui.db');
const PORT = 3200 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
let server;
let db;
let browser;
let serverOutput = '';

function waitForServer() {
  return new Promise((resolve, reject) => {
    let tries = 0;
    const timer = setInterval(async () => {
      tries++;
      try {
        const response = await fetch(BASE + '/health');
        if (response.ok) { clearInterval(timer); resolve(); }
      } catch (_) {}
      if (server && server.exitCode !== null) { clearInterval(timer); reject(new Error(`UI test server exited (${server.exitCode}): ${serverOutput.slice(-5000)}`)); }
      if (tries > 80) { clearInterval(timer); reject(new Error('UI test server did not start: ' + serverOutput.slice(-5000))); }
    }, 250);
  });
}

async function run() {
  fs.rmSync(RUNTIME, { recursive: true, force: true });
  fs.mkdirSync(RUNTIME, { recursive: true });
  const env = { ...process.env, DB_PATH, DATA_DIR: RUNTIME, UPLOAD_DIR: path.join(RUNTIME, 'uploads'), PORT: String(PORT), HOST: '127.0.0.1', QR_SECRET: 'ui-test-secret', NODE_ENV: 'test', SEED_DEMO: 'true', ADMIN_PASSWORD: 'UiAdmin@12345', CUSTOMER_PASSWORD: 'UiCustomer@12345', STAFF_PASSWORD: 'UiStaff@12345' };
  const seed = spawnSync(process.execPath, ['seed.js'], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(seed.status, 0, seed.stderr);
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', data => { serverOutput += data.toString(); });
  server.stderr.on('data', data => { serverOutput += data.toString(); process.stderr.write(data); });
  await waitForServer();
  db = new Database(DB_PATH);

  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });
  const errors = [];
  const customerContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const customer = await customerContext.newPage();
  customer.on('pageerror', error => errors.push(`customer: ${error.message}`));

  console.log('Running AZA MARKET browser journey...');
  await customer.goto(BASE + '/register');
  const email = `ui-${Date.now()}@example.com`;
  await customer.fill('input[name=name]', 'عميل اختبار الواجهة');
  await customer.fill('input[name=email]', email);
  await customer.fill('input[name=phone]', '0655555555');
  await customer.fill('input[name=password]', 'UiTest@12345');
  await customer.fill('textarea[name=address]', 'مراكش، حي النخيل');
  await customer.click('button[type=submit]');
  await customer.waitForLoadState('networkidle');
  assert.match(customer.url(), /\/account$/, (await customer.locator('body').innerText()).slice(-600));
  async function ensureCustomerSession() {
    for (let attempt = 0; attempt < 2; attempt++) {
      const hasSession = (await customerContext.cookies()).some(cookie => cookie.name === 'aza_session');
      if (hasSession) {
        await customer.goto(BASE + '/account');
        await customer.waitForLoadState('networkidle');
        if ((await customer.title()).includes('حسابي')) return;
      }
      await customer.goto(BASE + '/login');
      await customer.fill('input[name=email]', email);
      await customer.fill('input[name=password]', 'UiTest@12345');
      await customer.click('button[type=submit]');
      await customer.waitForLoadState('networkidle');
      if (!customer.url().endsWith('/account')) continue;
    }
    throw new Error('Customer session did not persist');
  }
  await ensureCustomerSession();
  console.log('PASS registration and login');

  db.prepare("INSERT INTO coupons (code,description,discount_type,discount_value,min_subtotal,active) VALUES ('UI5','خصم اختبار','fixed',5,0,1),('OFF10','موقوف','percent',10,0,0),('OLD10','منتهي','percent',10,0,1)").run();
  db.prepare("UPDATE coupons SET ends_at='2020-01-01T00:00:00.000Z' WHERE code='OLD10'").run();
  await customer.goto(BASE + '/');
  await customer.locator('#offers .offer-card').first().waitFor();
  const offersText = await customer.locator('#offers').innerText();
  assert.match(offersText, /UI5/); assert.doesNotMatch(offersText, /OFF10|OLD10/);
  assert.equal(await customer.locator('#offers [data-copy="UI5"]').count(), 1, 'copy-code button');
  console.log('PASS homepage offers section');
  await customer.goto(BASE + '/products');
  await customer.locator('[data-add]').first().click();
  assert.equal(await customer.locator('[data-cart-count]').first().innerText(), '1');
  await customer.goto(BASE + '/cart');
  await customer.locator('.cart-item').first().waitFor();
  await ensureCustomerSession();
  await customer.goto(BASE + '/cart');
  await customer.locator('#checkout-btn').waitFor();
  assert.match(await customer.locator('#checkout-payment').innerText(), /نقداً عند الاستلام أو التوصيل فقط/);
  assert.equal(await customer.locator('#checkout-form [name=payment_method], #checkout-form [autocomplete=cc-number]').count(), 0);
  if (process.env.AZA_CHECKOUT_SCREENSHOT) {
    await customer.setViewportSize({ width: 390, height: 844 });
    await customer.locator('.store-header').evaluate(el => { el.style.position = 'static'; });
    await customer.locator('#checkout-form').screenshot({ path: process.env.AZA_CHECKOUT_SCREENSHOT });
    await customer.setViewportSize({ width: 1280, height: 900 });
  }
  db.prepare("INSERT OR IGNORE INTO coupons (code,description,discount_type,discount_value,active) VALUES ('UI5','خصم اختبار','fixed',5,1)").run();
  await customer.fill('#coupon-code', 'UI5');
  await customer.locator('#coupon-apply').click();
  await customer.locator('#sum-discount-row:not(.hidden)').waitFor();
  assert.match(await customer.locator('#coupon-message').innerText(), /تم تطبيق الكوبون/);
  await customer.locator('#coupon-remove').click();
  await customer.locator('#sum-discount-row.hidden').waitFor({ state: 'hidden' });
  await customer.fill('#coupon-code', 'UI5');
  await customer.locator('#coupon-apply').click();
  await customer.locator('#sum-discount-row:not(.hidden)').waitFor();
  console.log('PASS coupon apply and remove in cart');
  await customer.locator('#checkout-btn').click();
  await customer.waitForLoadState('networkidle');
  assert.match(customer.url(), /\/account\/orders\/\d+\?created=1$/, (await customer.locator('body').innerText()).slice(-600));
  const orderId = Number(customer.url().match(/\/orders\/(\d+)/)[1]);
  assert.equal(db.prepare('SELECT coupon_code,discount_amount FROM orders WHERE id=?').get(orderId).coupon_code, 'UI5');
  assert.equal(db.prepare('SELECT discount_amount FROM orders WHERE id=?').get(orderId).discount_amount, 5);
  assert.match(await customer.locator('.order-detail-grid aside').innerText(), /نقداً عند الاستلام/);
  console.log('PASS cash-only cart and pickup checkout');

  const adminContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const admin = await adminContext.newPage();
  admin.on('pageerror', error => errors.push(`admin: ${error.message}`));
  async function loginAdmin() {
    for (let attempt = 0; attempt < 2; attempt++) {
      await admin.goto(BASE + '/login');
      await admin.fill('input[name=email]', 'admin@azamarket.ma');
      await admin.fill('input[name=password]', env.ADMIN_PASSWORD);
      await admin.click('button[type=submit]');
      await admin.waitForLoadState('networkidle');
      if (!admin.url().endsWith('/admin')) continue;
      const hasSession = (await admin.context().cookies()).some(cookie => cookie.name === 'aza_session');
      if (!hasSession) continue;
      await admin.reload({ waitUntil: 'networkidle' });
      if ((await admin.title()).includes('لوحة التحكم')) return;
    }
    throw new Error('Admin session did not persist');
  }
  await loginAdmin();
  await admin.goto(`${BASE}/admin/orders/${orderId}`);
  const confirmButton = admin.getByRole('button', { name: 'تأكيد وحجز المخزون' });
  if (await confirmButton.count() === 0) console.log('ORDER PAGE DEBUG:', admin.url(), (await admin.locator('body').innerText()).slice(-800));
  await confirmButton.click();
  await admin.waitForLoadState('networkidle');
  assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(orderId).status, 'CONFIRMED');
  console.log('PASS admin confirmation and stock reservation');

  await admin.goto(`${BASE}/admin/picking/${orderId}`);
  assert.equal(await admin.locator('input[type=hidden][name*=rows]').count(), 1);
  await admin.getByRole('button', { name: 'حفظ الفرز' }).click();
  await admin.waitForLoadState('networkidle');
  await admin.getByRole('button', { name: 'تحديد كجاهز' }).click();
  await admin.waitForLoadState('networkidle');
  assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(orderId).status, 'READY_FOR_PICKUP');
  console.log('PASS picking and ready notification');

  // Cash handover and POS sales require an open cash shift.
  await admin.goto(BASE + '/admin/cash');
  await admin.fill('input[name=opening_cash]', '0');
  await admin.getByRole('button', { name: 'فتح الصندوق' }).click();
  await admin.waitForLoadState('networkidle');
  assert.match(admin.url(), /\/admin\/cash\?opened=1$/);
  console.log('PASS open cash shift');

  await admin.goto(`${BASE}/admin/orders/${orderId}`);
  const token = await admin.locator('[data-copy]').getAttribute('data-copy');
  assert.ok(token && !token.includes('0655555555'));
  await admin.goto(BASE + '/admin/scanner');
  await admin.fill('#manual-token', token);
  await admin.click('#scan-form button[type=submit]');
  await admin.locator('#scanner-result').waitFor({ state: 'visible' });
  await admin.click('#confirm-handover');
  await admin.waitForFunction(() => {
    const text = document.querySelector('#scanner-status')?.textContent?.trim() || '';
    return text && !['جاهز للمسح.', 'جارٍ التحقق...', 'تم التحقق من الرمز'].includes(text);
  });
  const handoverStatus = await admin.locator('#scanner-status').innerText();
  assert.match(handoverStatus, /تم تأكيد التسليم/, `QR handover failed: ${handoverStatus}`);
  assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(orderId).status, 'DELIVERED');
  console.log('PASS QR scan and handover');

  const fallbackQr = await QRCode.toDataURL('aza-jsqr-fallback-test', { width: 320 });
  const decoded = await admin.evaluate(async src => {
    const image = new Image(); image.src = src; await image.decode();
    const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
    const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    return window.jsQR(pixels.data, pixels.width, pixels.height)?.data;
  }, fallbackQr);
  assert.equal(decoded, 'aza-jsqr-fallback-test');
  console.log('PASS jsQR browser fallback decoder');

  await ensureCustomerSession();
  await customer.goto(`${BASE}/account/orders/${orderId}`);
  assert.equal(await customer.locator('.qr-box img').count(), 1);
  assert.match(await customer.locator('.badge').first().innerText(), /مكتمل/);
  console.log('PASS customer completed order and QR');

  const sku = `UI-${Date.now()}`;
  await admin.goto(BASE + '/admin/products/new');
  await admin.fill('input[name=name_ar]', 'منتج اختبار الصورة');
  await admin.fill('input[name=sku]', sku);
  await admin.fill('input[name=barcode]', `99${Date.now()}`);
  await admin.fill('input[name=purchase_price]', '2');
  await admin.fill('input[name=selling_price]', '3');
  await admin.fill('input[name=stock]', '5');
  await admin.fill('input[name=low_stock_threshold]', '1');
  await admin.locator('select[name=unit]').selectOption('kg');
  // Submit the native browser form so Chromium preserves the multipart
  // file stream. The test-only origin guard handles Chromium's null Origin
  // together with Sec-Fetch-Site: same-origin; production remains strict.
  await admin.locator('input[type=file]').setInputFiles(path.join(ROOT, 'hero-groceries.jpg'));
  await admin.locator('.admin-form button[type=submit]').click();
  await admin.waitForLoadState('networkidle');
  const uploadResultBody = await admin.locator('body').innerText();
  if (!/\/admin\/products\?created=1$/.test(admin.url())) {
    console.error('PRODUCT UPLOAD RESPONSE:', JSON.stringify({ url: admin.url(), body: uploadResultBody }));
  }
  assert.match(admin.url(), /\/admin\/products\?created=1$/, uploadResultBody);
  const uploaded = db.prepare('SELECT * FROM products WHERE sku=?').get(sku);
  assert.ok(uploaded.image.startsWith('/uploads/'));
  assert.ok(fs.existsSync(path.join(RUNTIME, 'uploads', path.basename(uploaded.image))));
  console.log('PASS product image upload');

  await customer.goto(BASE + '/products/' + uploaded.id);
  await customer.fill('#detail-qty', '0.5');
  await customer.click('#detail-add');
  await customer.goto(BASE + '/cart');
  const storefrontQuantity = customer.locator('[data-qty]');
  await storefrontQuantity.waitFor();
  assert.equal(await storefrontQuantity.getAttribute('step'), '0.01');
  assert.equal(await storefrontQuantity.inputValue(), '0.5');
  await customer.click('#checkout-btn');
  await customer.waitForURL(/\/account\/orders\/\d+\?created=1$/);
  const fractionalOrderId = Number(customer.url().match(/\/account\/orders\/(\d+)\?created=1$/)[1]);
  assert.equal(db.prepare('SELECT quantity_ordered FROM order_items WHERE order_id=? AND product_id=?').get(fractionalOrderId, uploaded.id).quantity_ordered, 0.5);
  console.log('PASS fractional kilogram storefront checkout');

  await admin.goto(BASE + '/admin/pos');
  await admin.locator(`[data-pos-add="${uploaded.id}"]`).click();
  const weightQuantity = admin.locator(`[data-pos-qty="${uploaded.id}"]`);
  assert.equal(await weightQuantity.getAttribute('step'), '0.01');
  await weightQuantity.fill('0.5');
  await weightQuantity.press('Tab');
  assert.equal(await weightQuantity.inputValue(), '0.5');
  assert.match(await admin.locator('#pos-total').innerText(), /1,50|1\.50/);
  await admin.fill('#pos-paid', '1.5');
  await admin.click('#pos-pay');
  await admin.waitForURL(/\/admin\/sales\/\d+$/);
  const posSaleId = Number(admin.url().match(/\/admin\/sales\/(\d+)$/)[1]);
  assert.equal(db.prepare('SELECT quantity FROM sale_items WHERE sale_id=? AND product_id=?').get(posSaleId, uploaded.id).quantity, 0.5);
  console.log('PASS fractional kilogram POS sale');

  await customer.setViewportSize({ width: 390, height: 844 });
  await customer.goto(BASE + '/');
  assert.equal(await customer.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
  console.log('PASS mobile layout');

  const health = await fetch(BASE + '/health').then(response => response.json());
  assert.equal(health.status, 'ok');
  assert.deepEqual(errors, []);
  console.log('PASS health endpoint and no browser JavaScript errors');

  await browser.close();
  console.log('\nBrowser journey completed successfully.');
}

run().catch(error => { console.error('\nUI TEST FAILED:', error); process.exitCode = 1; }).finally(async () => {
  try { await browser?.close(); } catch (_) {}
  try { db?.close(); } catch (_) {}
  if (server && server.exitCode === null) {
    server.kill('SIGTERM');
    await Promise.race([once(server, 'exit'), new Promise(resolve => setTimeout(resolve, 2000))]);
    if (server.exitCode === null) server.kill('SIGKILL');
  }
  setTimeout(() => fs.rmSync(RUNTIME, { recursive: true, force: true }), 100);
});
