'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function run() {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'aza-market-permissions-'));
  process.env.DATA_DIR = runtime;
  process.env.DB_PATH = path.join(runtime, 'permissions.db');
  process.env.UPLOAD_DIR = path.join(runtime, 'uploads');
  process.env.NODE_ENV = 'test';
  process.env.QR_SECRET = 'permissions-integration-test-secret';

  const { db } = require('./database');
  const { sha256 } = require('./auth');
  const app = require('./server');
  let server;

  function makeUser(name, email, role, permissions = []) {
    return db.prepare(`INSERT INTO users (name,email,phone,password_hash,role,permissions)
      VALUES (?,?,?,'test-hash',?,?)`).run(name, email, '0600000000', role, JSON.stringify(permissions)).lastInsertRowid;
  }
  function makeCookie(userId) {
    const token = `test-session-${userId}-${Math.random()}`;
    const csrf = `csrf-${userId}`;
    db.prepare('INSERT INTO sessions (token_hash,csrf_token,user_id,expires_at) VALUES (?,?,?,?)')
      .run(sha256(token), csrf, userId, new Date(Date.now() + 3600000).toISOString());
    return { cookie: `aza_session=${token}`, csrf };
  }

  try {
    const adminId = makeUser('مدير التكامل', 'admin-permissions@example.test', 'admin');
    const posId = makeUser('موظف الصندوق', 'pos-permissions@example.test', 'staff', ['pos']);
    const inventoryId = makeUser('موظف المخزون', 'inventory-permissions@example.test', 'staff', ['inventory.read']);
    const productManagerId = makeUser('مسؤول المنتجات', 'product-manager-permissions@example.test', 'staff', ['products.manage']);
    const limitedId = makeUser('موظف محدود', 'limited-permissions@example.test', 'staff', []);
    const malformedId = db.prepare(`INSERT INTO users (name,email,phone,password_hash,role,permissions) VALUES ('موظف بصلاحيات تالفة','malformed-permissions@example.test','0600000000','test-hash','staff','not-json')`).run().lastInsertRowid;
    const financeId = makeUser('موظف مالي', 'finance-permissions@example.test', 'staff', ['suppliers.manage','customers.manage','purchases.manage','cash']);
    const scannerId = makeUser('موظف التسليم', 'scanner-permissions@example.test', 'staff', ['scanner']);
    const reporterId = makeUser('موظف التقارير', 'reporter-permissions@example.test', 'staff', ['reports.view']);
    const expenseManagerId = makeUser('مسؤول المصاريف', 'expense-permissions@example.test', 'staff', ['expenses.manage']);
    const customerId = makeUser('زبون تجريبي', 'customer-permissions@example.test', 'customer', ['pos','inventory.read']);
    const productId = db.prepare("INSERT INTO products (sku,name_ar,purchase_price,selling_price,stock,unit) VALUES ('AUDIT-TEST','منتج اختبار',4,10,5,'piece')").run().lastInsertRowid;

    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const sessions = new Map([
      ['admin', makeCookie(adminId)],
      ['pos', makeCookie(posId)],
      ['inventory', makeCookie(inventoryId)],
      ['productManager', makeCookie(productManagerId)],
      ['limited', makeCookie(limitedId)],
      ['malformed', makeCookie(malformedId)],
      ['finance', makeCookie(financeId)],
      ['scanner', makeCookie(scannerId)],
      ['reporter', makeCookie(reporterId)],
      ['expenseManager', makeCookie(expenseManagerId)],
      ['customer', makeCookie(customerId)]
    ]);

    async function getAs(role, route) {
      return fetch(base + route, { headers: { cookie: sessions.get(role).cookie } });
    }

    assert.equal((await getAs('admin', '/admin/staff')).status, 200, 'admin can manage staff');
    assert.equal((await getAs('pos', '/admin/staff')).status, 403, 'staff cannot manage staff');
    assert.equal((await getAs('customer', '/admin/staff')).status, 403, 'customer cannot manage staff');

    assert.equal((await getAs('admin', '/admin/pos')).status, 200, 'admin bypasses POS permission');
    assert.equal((await getAs('pos', '/admin/pos')).status, 200, 'POS permission grants POS access');
    assert.equal((await getAs('inventory', '/admin/pos')).status, 403, 'inventory-only staff cannot use POS');
    assert.equal((await getAs('limited', '/admin/pos')).status, 403, 'staff without POS permission is denied');
    assert.equal((await getAs('malformed', '/admin/pos')).status, 403, 'malformed stored permissions fail closed');
    assert.equal((await getAs('malformed', '/admin/cash')).status, 403, 'malformed stored permissions cannot access cash');
    assert.equal((await getAs('customer', '/admin/pos')).status, 403, 'customer cannot use POS even with forged permissions');

    assert.equal((await getAs('inventory', '/admin/inventory')).status, 200, 'inventory.read grants inventory view');
    assert.equal((await getAs('pos', '/admin/inventory')).status, 403, 'POS-only staff cannot view inventory');
    assert.equal((await getAs('admin', '/admin/inventory')).status, 200, 'admin bypasses inventory permission');

    assert.equal((await getAs('admin', '/admin/audit')).status, 200, 'admin can read audit log');
    assert.equal((await getAs('pos', '/admin/audit')).status, 403, 'staff cannot read audit log');
    assert.equal((await getAs('customer', '/admin/audit')).status, 403, 'customer cannot read audit log');
    assert.equal((await getAs('finance', '/admin/cash')).status, 200, 'cash permission grants cash register access');
    assert.equal((await getAs('pos', '/admin/cash')).status, 403, 'POS-only staff cannot access cash register');
    assert.equal((await getAs('scanner', '/admin/scanner')).status, 200, 'scanner permission grants QR scanner access');
    assert.equal((await getAs('pos', '/admin/scanner')).status, 403, 'POS-only staff cannot access QR scanner');
    assert.equal((await getAs('reporter', '/admin/reports')).status, 200, 'reports permission grants financial reports access');
    assert.equal((await getAs('pos', '/admin/reports/export')).status, 403, 'POS-only staff cannot export financial reports');
    assert.equal((await getAs('finance', '/admin/backups')).status, 403, 'finance staff cannot access administrator backups');
    assert.equal((await getAs('expenseManager', '/admin/expenses')).status, 200, 'expenses permission grants expense management');
    const protectedExpenseId = db.prepare("INSERT INTO expenses (title,amount,category,payment_method) VALUES ('protected expense',9,'other','cash')").run().lastInsertRowid;
    const deniedExpenseDelete = await fetch(base + '/admin/expenses/' + protectedExpenseId + '/delete', {
      method: 'POST',
      headers: { cookie: sessions.get('expenseManager').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: sessions.get('expenseManager').csrf }),
      redirect: 'manual'
    });
    assert.equal(deniedExpenseDelete.status, 403, 'expense managers cannot delete expenses without administrator role');
    assert.ok(db.prepare('SELECT id FROM expenses WHERE id=?').get(protectedExpenseId), 'denied expense deletion leaves expense intact');

    const cashRegister = require('./cash-register.sqlite');
    const cashSession = cashRegister.openSession({ openingCash: 0 });
    const posSale = await fetch(base + '/api/admin/pos', {
      method: 'POST',
      headers: { cookie: sessions.get('admin').cookie, 'content-type': 'application/json', 'x-csrf-token': sessions.get('admin').csrf },
      body: JSON.stringify({ items: [{ product_id: productId, quantity: 1 }], paid: 10, idempotency_key: '22222222-2222-4222-8222-222222222222' })
    });
    assert.equal(posSale.status, 201, 'admin can complete POS sale');
    const saleData = await posSale.json();
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='sale.created' AND entity_id=?").get(String(saleData.id)).count, 1, 'POS sale is recorded in audit log');
    cashRegister.closeSession({ sessionId: cashSession.id, countedCash: cashRegister.getOpenSession().expected_cash });

    const expensePost = await fetch(base + '/admin/expenses', {
      method: 'POST',
      headers: { cookie: sessions.get('admin').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: sessions.get('admin').csrf, title: 'مصاريف اختبار', amount: '15', category: 'other' }),
      redirect: 'manual'
    });
    assert.equal(expensePost.status, 302, 'admin can create an expense');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='expense.created'").get().count, 1, 'expense is recorded in audit log');

    const pickingOrderId = db.prepare(`INSERT INTO orders (order_number,customer_name,phone,fulfillment,status,products_subtotal,total,quoted_total)
      VALUES ('PICK-AUDIT-TEST','زبون اختبار','0600000000','pickup','CONFIRMED',10,10,10)`).run().lastInsertRowid;
    const pickingItemId = db.prepare(`INSERT INTO order_items (order_id,product_id,name_snapshot,unit_snapshot,price_snapshot,cost_snapshot,quantity_ordered)
      VALUES (?,?, 'منتج اختبار','piece',10,4,1)`).run(pickingOrderId, productId).lastInsertRowid;
    const pickingPost = await fetch(base + '/admin/picking/' + pickingOrderId, {
      method: 'POST',
      headers: { cookie: sessions.get('admin').cookie, 'content-type': 'application/json', 'x-csrf-token': sessions.get('admin').csrf },
      body: JSON.stringify({ rows: [{ id: pickingItemId, actual: 1, missing_reason: '' }] }),
      redirect: 'manual'
    });
    assert.equal(pickingPost.status, 302, 'admin can update order picking');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='order.picking_updated' AND entity_id=?").get(String(pickingOrderId)).count, 1, 'order picking update is recorded in audit log');

    const financeCashSession = cashRegister.openSession({ openingCash: 0 });
    const supplierId = db.prepare("INSERT INTO suppliers (name,balance) VALUES ('مورد اختبار',10)").run().lastInsertRowid;
    const supplierPaymentDenied = await fetch(base + '/admin/suppliers/' + supplierId + '/payment', {
      method: 'POST',
      headers: { cookie: sessions.get('pos').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: sessions.get('pos').csrf, amount: '5' }),
      redirect: 'manual'
    });
    assert.equal(supplierPaymentDenied.status, 403, 'POS-only staff cannot record supplier payments');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM supplier_payments WHERE supplier_id=?').get(supplierId).count, 0, 'denied supplier payment does not mutate data');

    const supplierPayment = await fetch(base + '/admin/suppliers/' + supplierId + '/payment', {
      method: 'POST',
      headers: { cookie: sessions.get('finance').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: sessions.get('finance').csrf, amount: '5', note: 'اختبار أداء مورد' }),
      redirect: 'manual'
    });
    assert.equal(supplierPayment.status, 302, 'finance staff can record supplier payment');
    assert.equal(supplierPayment.headers.get('location'), '/admin/suppliers?paid=1', 'finance staff payment succeeds; supplier balance='+JSON.stringify(db.prepare('SELECT balance FROM suppliers WHERE id=?').get(supplierId))+'; payments='+JSON.stringify(db.prepare('SELECT * FROM supplier_payments WHERE supplier_id=?').all(supplierId)));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='supplier.payment_recorded' AND entity_id=?").get(String(supplierId)).count, 1, 'supplier payment is audited');

    const customerPaymentDenied = await fetch(base + '/admin/customers/' + customerId + '/payment', {
      method: 'POST',
      headers: { cookie: sessions.get('pos').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: sessions.get('pos').csrf, amount: '3' }),
      redirect: 'manual'
    });
    assert.equal(customerPaymentDenied.status, 403, 'POS-only staff cannot record customer payments');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_payments WHERE customer_id=?').get(customerId).count, 0, 'denied customer payment does not mutate data');

    const customerPayment = await fetch(base + '/admin/customers/' + customerId + '/payment', {
      method: 'POST',
      headers: { cookie: sessions.get('finance').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: sessions.get('finance').csrf, amount: '3', note: 'اختبار أداء زبون' }),
      redirect: 'manual'
    });
    assert.equal(customerPayment.status, 302, 'finance staff can record customer payment');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='customer.payment_recorded' AND entity_id=?").get(String(customerId)).count, 1, 'customer payment is audited');
    cashRegister.closeSession({ sessionId: financeCashSession.id, countedCash: cashRegister.getOpenSession().expected_cash });

    const purchasesBeforeDenied = db.prepare('SELECT COUNT(*) AS count FROM purchases').get().count;
    const stockBeforeDeniedPurchase = db.prepare('SELECT stock FROM products WHERE id=?').get(productId).stock;
    const deniedPurchase = await fetch(base + '/admin/purchases', {
      method: 'POST',
      headers: { cookie: sessions.get('pos').cookie, 'content-type': 'application/json', 'x-csrf-token': sessions.get('pos').csrf },
      body: JSON.stringify({ supplier_id: supplierId, reference: 'PUR-DENIED-TEST', paid: 0, items: [{ product_id: productId, quantity: 3, unit_cost: 4 }] }),
      redirect: 'manual'
    });
    assert.equal(deniedPurchase.status, 403, 'POS-only staff cannot receive purchases');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM purchases').get().count, purchasesBeforeDenied, 'denied purchase does not create a purchase');
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=?').get(productId).stock, stockBeforeDeniedPurchase, 'denied purchase does not increase stock');

    const purchaseBeforeStock = db.prepare('SELECT stock FROM products WHERE id=?').get(productId).stock;
    const purchasePost = await fetch(base + '/admin/purchases', {
      method: 'POST',
      headers: { cookie: sessions.get('finance').cookie, 'content-type': 'application/json', 'x-csrf-token': sessions.get('finance').csrf },
      body: JSON.stringify({ supplier_id: supplierId, reference: 'PUR-AUDIT-TEST', paid: 0, notes: 'اختبار استلام مشتريات', items: [{ product_id: productId, quantity: 2, unit_cost: 4 }] }),
      redirect: 'manual'
    });
    assert.equal(purchasePost.status, 302, 'finance staff can receive a purchase');
    const purchase = db.prepare("SELECT id,total FROM purchases WHERE reference='PUR-AUDIT-TEST'").get();
    assert.ok(purchase, 'purchase is saved');
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=?').get(productId).stock, purchaseBeforeStock + 2, 'purchase increases product stock');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='purchase.received' AND entity_id=?").get(String(purchase.id)).count, 1, 'purchase receipt is audited');

    const deniedReturn = await fetch(base + '/admin/sales/' + saleData.id + '/return', {
      method: 'POST',
      headers: { cookie: sessions.get('pos').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: sessions.get('pos').csrf, product_id: String(productId), quantity: '1', reason: 'اختبار صلاحية', restock: '1' }),
      redirect: 'manual'
    });
    assert.equal(deniedReturn.status, 403, 'POS-only staff cannot process cash returns');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM sale_returns WHERE sale_id=?').get(saleData.id).count, 0, 'denied sale return does not mutate data');

    const saleReturn = await fetch(base + '/admin/sales/' + saleData.id + '/return', {
      method: 'POST',
      headers: { cookie: sessions.get('admin').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: sessions.get('admin').csrf, product_id: String(productId), quantity: '1', reason: 'اختبار إرجاع', restock: '1' }),
      redirect: 'manual'
    });
    assert.equal(saleReturn.status, 302, 'admin can process a sale return');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='sale.returned' AND entity_id=?").get(String(saleData.id)).count, 1, 'sale return is audited');

    const stockAfterFirstReturn = db.prepare('SELECT stock FROM products WHERE id=?').get(productId).stock;
    const duplicateReturn = await fetch(base + '/admin/sales/' + saleData.id + '/return', {
      method: 'POST',
      headers: { cookie: sessions.get('admin').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: sessions.get('admin').csrf, product_id: String(productId), quantity: '1', reason: 'محاولة إرجاع مكرر', restock: '1' }),
      redirect: 'manual'
    });
    assert.equal(duplicateReturn.status, 302, 'invalid duplicate return is handled with a redirect');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM sale_returns WHERE sale_id=?').get(saleData.id).count, 1, 'duplicate return is not recorded');
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=?').get(productId).stock, stockAfterFirstReturn, 'duplicate return does not increase stock');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='sale.returned' AND entity_id=?").get(String(saleData.id)).count, 1, 'rejected duplicate return is not audited as a success');

    const customerBalanceBefore = db.prepare('SELECT balance FROM users WHERE id=?').get(customerId).balance;
    const customerChargeDenied = await fetch(base + '/admin/customers/' + customerId + '/charge', {
      method: 'POST',
      headers: { cookie: sessions.get('pos').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: sessions.get('pos').csrf, amount: '7' }),
      redirect: 'manual'
    });
    assert.equal(customerChargeDenied.status, 403, 'POS-only staff cannot charge customer balance');
    assert.equal(db.prepare('SELECT balance FROM users WHERE id=?').get(customerId).balance, customerBalanceBefore, 'denied customer charge does not mutate balance');

    const customerCharge = await fetch(base + '/admin/customers/' + customerId + '/charge', {
      method: 'POST',
      headers: { cookie: sessions.get('finance').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: sessions.get('finance').csrf, amount: '7' }),
      redirect: 'manual'
    });
    assert.equal(customerCharge.status, 302, 'finance staff can charge customer balance');
    assert.equal(db.prepare('SELECT balance FROM users WHERE id=?').get(customerId).balance, customerBalanceBefore + 7, 'customer charge updates balance');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='customer.balance_charged' AND entity_id=?").get(String(customerId)).count, 1, 'customer charge is audited');

    const stockBeforeReadOnlyAttempt = db.prepare('SELECT stock FROM products WHERE id=?').get(productId).stock;
    const movementsBeforeReadOnlyAttempt = db.prepare('SELECT COUNT(*) AS count FROM stock_movements WHERE product_id=?').get(productId).count;
    const readOnlyStockPost = await fetch(base + '/admin/products/' + productId + '/stock', {
      method: 'POST',
      headers: { cookie: sessions.get('inventory').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: sessions.get('inventory').csrf, delta: '2', note: 'اختبار منع تعديل المخزون' }),
      redirect: 'manual'
    });
    assert.equal(readOnlyStockPost.status, 403, 'inventory.read staff cannot adjust stock');
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=?').get(productId).stock, stockBeforeReadOnlyAttempt, 'read-only stock denial leaves product stock unchanged');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM stock_movements WHERE product_id=?').get(productId).count, movementsBeforeReadOnlyAttempt, 'read-only stock denial creates no movement');

    const adminStockBefore = db.prepare('SELECT stock FROM products WHERE id=?').get(productId).stock;
    const adminMovementsBefore = db.prepare('SELECT COUNT(*) AS count FROM stock_movements WHERE product_id=?').get(productId).count;
    const adminStockPost = await fetch(base + '/admin/products/' + productId + '/stock', {
      method: 'POST',
      headers: { cookie: sessions.get('admin').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: sessions.get('admin').csrf, delta: '2', note: 'اختبار تسوية المخزون' }),
      redirect: 'manual'
    });
    assert.equal(adminStockPost.status, 302, 'admin can adjust stock');
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=?').get(productId).stock, adminStockBefore + 2, 'admin stock adjustment updates product quantity');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM stock_movements WHERE product_id=?').get(productId).count, adminMovementsBefore + 1, 'admin stock adjustment creates one movement');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='inventory.stock_adjusted' AND entity_id=?").get(String(productId)).count, 1, 'admin stock adjustment is audited');

    const stockBeforeRollback = db.prepare('SELECT stock FROM products WHERE id=?').get(productId).stock;
    const movementsBeforeRollback = db.prepare('SELECT COUNT(*) AS count FROM stock_movements WHERE product_id=?').get(productId).count;
    const auditsBeforeRollback = db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='inventory.stock_adjusted' AND entity_id=?").get(String(productId)).count;
    db.exec(`CREATE TRIGGER reject_stock_movement BEFORE INSERT ON stock_movements
      WHEN NEW.product_id = ${productId}
      BEGIN SELECT RAISE(ABORT, 'simulated stock movement failure'); END;`);
    const failedStockPost = await fetch(base + '/admin/products/' + productId + '/stock', {
      method: 'POST',
      headers: { cookie: sessions.get('admin').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: sessions.get('admin').csrf, delta: '3', note: 'اختبار التراجع الذري' }),
      redirect: 'manual'
    });
    db.exec('DROP TRIGGER reject_stock_movement');
    assert.equal(failedStockPost.status, 302, 'stock adjustment failure is handled');
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=?').get(productId).stock, stockBeforeRollback, 'failed stock movement rolls back product quantity');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM stock_movements WHERE product_id=?').get(productId).count, movementsBeforeRollback, 'failed stock movement creates no partial movement');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='inventory.stock_adjusted' AND entity_id=?").get(String(productId)).count, auditsBeforeRollback, 'failed stock adjustment creates no partial audit event');

    const zeroStockProductPost = await fetch(base + '/admin/products', {
      method: 'POST',
      headers: { cookie: sessions.get('productManager').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        _csrf: sessions.get('productManager').csrf,
        sku: 'PRODUCT-MANAGER-ZERO-STOCK',
        name_ar: 'منتج بصفر مخزون',
        purchase_price: '2',
        selling_price: '5',
        stock: '0',
        unit: 'piece',
        low_stock_threshold: '1',
        active: '1'
      }),
      redirect: 'manual'
    });
    assert.equal(zeroStockProductPost.status, 302, 'products.manage can create a product without initial stock');
    const zeroStockProduct = db.prepare("SELECT id,stock FROM products WHERE sku='PRODUCT-MANAGER-ZERO-STOCK'").get();
    assert.ok(zeroStockProduct, 'zero-stock product is created');
    assert.equal(zeroStockProduct.stock, 0, 'zero-stock product starts with no inventory');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM stock_movements WHERE product_id=?").get(zeroStockProduct.id).count, 0, 'zero-stock product creates no stock movement');

    const adminInitialStockPost = await fetch(base + '/admin/products', {
      method: 'POST',
      headers: { cookie: sessions.get('admin').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        _csrf: sessions.get('admin').csrf,
        sku: 'ADMIN-INITIAL-STOCK-OK',
        name_ar: 'منتج برصيد افتتاحي',
        purchase_price: '2',
        selling_price: '5',
        stock: '4',
        unit: 'piece',
        low_stock_threshold: '1',
        active: '1'
      }),
      redirect: 'manual'
    });
    assert.equal(adminInitialStockPost.status, 302, 'admin can create a product with initial stock');
    const adminInitialStockProduct = db.prepare("SELECT id,stock FROM products WHERE sku='ADMIN-INITIAL-STOCK-OK'").get();
    assert.ok(adminInitialStockProduct, 'admin initial-stock product is created');
    assert.equal(adminInitialStockProduct.stock, 4, 'admin initial-stock quantity is saved');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM stock_movements WHERE product_id=? AND type='adjustment'").get(adminInitialStockProduct.id).count, 1, 'initial stock creates one movement');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='product.created' AND entity_id=?").get(String(adminInitialStockProduct.id)).count, 1, 'product creation is audited');

    const productCountBeforeDeniedInitialStock = db.prepare('SELECT COUNT(*) AS count FROM products').get().count;
    const movementCountBeforeDeniedInitialStock = db.prepare('SELECT COUNT(*) AS count FROM stock_movements').get().count;
    const deniedInitialStockProductPost = await fetch(base + '/admin/products', {
      method: 'POST',
      headers: { cookie: sessions.get('productManager').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        _csrf: sessions.get('productManager').csrf,
        sku: 'PRODUCT-MANAGER-DENIED-INITIAL-STOCK',
        name_ar: 'منتج برصيد مرفوض',
        purchase_price: '2',
        selling_price: '5',
        stock: '3',
        unit: 'piece',
        low_stock_threshold: '1',
        active: '1'
      }),
      redirect: 'manual'
    });
    assert.equal(deniedInitialStockProductPost.status, 403, 'products.manage alone cannot create a product with initial stock');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM products WHERE sku='PRODUCT-MANAGER-DENIED-INITIAL-STOCK'").get().count, 0, 'denied initial-stock creation does not create a product');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM products').get().count, productCountBeforeDeniedInitialStock, 'denied initial-stock creation leaves product count unchanged');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM stock_movements').get().count, movementCountBeforeDeniedInitialStock, 'denied initial-stock creation creates no stock movement');

    const productBeforeUnauthorizedEdit = db.prepare('SELECT * FROM products WHERE id=?').get(productId);
    const movementsBeforeUnauthorizedEdit = db.prepare('SELECT COUNT(*) AS count FROM stock_movements WHERE product_id=?').get(productId).count;
    const unauthorizedProductStockEdit = await fetch(base + '/admin/products/' + productId + '/edit', {
      method: 'POST',
      headers: { cookie: sessions.get('productManager').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        _csrf: sessions.get('productManager').csrf,
        sku: productBeforeUnauthorizedEdit.sku,
        barcode: productBeforeUnauthorizedEdit.barcode || '',
        name_ar: productBeforeUnauthorizedEdit.name_ar,
        name_fr: productBeforeUnauthorizedEdit.name_fr || '',
        description: productBeforeUnauthorizedEdit.description || '',
        category_id: productBeforeUnauthorizedEdit.category_id || '',
        purchase_price: String(productBeforeUnauthorizedEdit.purchase_price),
        selling_price: String(productBeforeUnauthorizedEdit.selling_price),
        stock: String(productBeforeUnauthorizedEdit.stock + 5),
        unit: productBeforeUnauthorizedEdit.unit,
        low_stock_threshold: String(productBeforeUnauthorizedEdit.low_stock_threshold),
        expiry_date: productBeforeUnauthorizedEdit.expiry_date || '',
        active: '1'
      }),
      redirect: 'manual'
    });
    assert.equal(unauthorizedProductStockEdit.status, 403, 'products.manage alone cannot change product stock');
    assert.equal(db.prepare('SELECT stock FROM products WHERE id=?').get(productId).stock, productBeforeUnauthorizedEdit.stock, 'unauthorized product edit leaves stock unchanged');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM stock_movements WHERE product_id=?').get(productId).count, movementsBeforeUnauthorizedEdit, 'unauthorized product edit creates no stock movement');

    const deniedPost = await fetch(base + '/admin/products/1/stock', {
      method: 'POST',
      headers: { cookie: sessions.get('pos').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: sessions.get('pos').csrf, delta: '1' })
    });
    assert.equal(deniedPost.status, 403, 'permission denial happens before stock mutation');

    const archiveActiveBefore = db.prepare('SELECT active FROM products WHERE id=?').get(productId).active;
    db.exec("CREATE TRIGGER reject_archive_audit BEFORE INSERT ON audit_log WHEN NEW.action='product.archived' BEGIN SELECT RAISE(ABORT, 'simulated archive audit failure'); END;");
    const failedArchive = await fetch(base + '/admin/products/' + productId + '/archive', {
      method: 'POST',
      headers: { cookie: sessions.get('admin').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: sessions.get('admin').csrf }),
      redirect: 'manual'
    });
    db.exec('DROP TRIGGER reject_archive_audit');
    assert.equal(failedArchive.status, 302, 'archive audit failure is handled');
    assert.equal(db.prepare('SELECT active FROM products WHERE id=?').get(productId).active, archiveActiveBefore, 'failed archive audit rolls back product deactivation');

    const atomicOrderId = db.prepare(`INSERT INTO orders (order_number,customer_name,phone,fulfillment,status,products_subtotal,total,quoted_total)
      VALUES ('ORDER-AUDIT-ATOMIC','زبون اختبار','0600000000','pickup','NEW',10,10,10)`).run().lastInsertRowid;
    db.prepare(`INSERT INTO order_items (order_id,product_id,name_snapshot,unit_snapshot,price_snapshot,cost_snapshot,quantity_ordered,quantity_actual)
      VALUES (?,?, 'منتج اختبار','piece',10,4,1,1)`).run(atomicOrderId, productId);
    const reservedBeforeFailedConfirm = db.prepare('SELECT reserved FROM products WHERE id=?').get(productId).reserved;
    db.exec("CREATE TRIGGER reject_order_audit BEFORE INSERT ON audit_log WHEN NEW.action='order.confirm' BEGIN SELECT RAISE(ABORT, 'simulated order audit failure'); END;");
    const failedConfirm = await fetch(base + '/admin/orders/' + atomicOrderId + '/action', {
      method: 'POST',
      headers: { cookie: sessions.get('admin').cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: sessions.get('admin').csrf, action: 'confirm' }),
      redirect: 'manual'
    });
    db.exec('DROP TRIGGER reject_order_audit');
    assert.equal(failedConfirm.status, 302, 'order confirmation audit failure is handled');
    assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(atomicOrderId).status, 'NEW', 'failed order audit rolls back order confirmation');
    assert.equal(db.prepare('SELECT reserved FROM products WHERE id=?').get(productId).reserved, reservedBeforeFailedConfirm, 'failed order audit rolls back stock reservation');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM order_events WHERE order_id=?').get(atomicOrderId).count, 0, 'failed order audit rolls back order events');

    console.log('PASS Express permission integration: admin bypass, staff allow/deny, customer isolation, admin-only staff/audit and protected stock mutation');
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    db.close();
    fs.rmSync(runtime, { recursive: true, force: true });
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
