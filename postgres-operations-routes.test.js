'use strict';

const assert = require('node:assert/strict');
const { createPostgresOperationsRouter } = require('./postgres-operations-routes');

function fakeExpress() {
  const routes = new Map();
  return { Router() { return {
    routes,
    get(path, ...handlers) { routes.set('GET ' + path, handlers); },
    post(path, ...handlers) { routes.set('POST ' + path, handlers); }
  }; } };
}

async function invoke(router, key, req = {}) {
  const handlers = router.routes.get(key);
  assert.ok(handlers, 'missing route ' + key);
  const res = {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; }
  };
  let error;
  const next = e => { if (e) error = e; };
  for (const handler of handlers) {
    await handler(req, res, next);
    if (error || res.statusCode >= 400 || res.body) break;
  }
  if (error) throw error;
  return res;
}

async function main() {
  const calls = [];
  let cashShiftOpen = true;
  const stub = name => new Proxy({}, { get(_target, method) {
    return async (...args) => { calls.push([name, method, ...args]); if (name === 'cashRegister' && method === 'getOpenSession') return cashShiftOpen ? { id: 9 } : null; if (name === 'users' && method === 'getUserById') return { id: Number(args[0]), role: 'staff', active: true }; return { method, args }; };
  }});
  const repos = {
    catalog: stub('catalog'), inventory: stub('inventory'), orders: stub('orders'), users: stub('users'), authService: stub('authService'), audit: stub('audit'), sales: stub('sales'),
    suppliers: stub('suppliers'), purchases: stub('purchases'),
    customerPayments: stub('customerPayments'), expenses: stub('expenses'), reports: stub('reports'), cashRegister: stub('cashRegister'), notifications: stub('notifications'), storeSettings: stub('storeSettings'), coupons: stub('coupons')
  };
  const requireStaff = (req, res, next) => {
    if (!req.user || !['staff', 'admin'].includes(req.user.role)) return res.status(403).json({ ok: false });
    next();
  };
  const requirePermission = permission => (req, res, next) => {
    if (req.user?.role === 'admin' || req.user?.permissions?.includes(permission)) return next();
    return res.status(req.user ? 403 : 401).json({ ok: false });
  };
  const requireAdmin = (req, res, next) => {
    if (!req.user || req.user.role !== 'admin') return res.status(403).json({ ok: false });
    next();
  };
  const router = createPostgresOperationsRouter({ express: fakeExpress(), ...repos, requireStaff, requireAdmin, requirePermission });
  const admin = { id: 2, role: 'admin', name: 'Admin' };
  let response = await invoke(router, 'GET /admin/api/audit', { user: admin, query: { q: 'cash', actor_id: '2', limit: '25' } });
  assert.equal(calls.at(-1)[0], 'audit');
  assert.equal(calls.at(-1)[1], 'list');
  assert.deepEqual(calls.at(-1)[2], { actorUserId: '2', action: null, entityType: null, query: 'cash', limit: '25' });
  response = await invoke(router, 'GET /admin/api/settings', { user: admin });
  assert.equal(calls.at(-1)[0], 'storeSettings');
  assert.equal(calls.at(-1)[1], 'getSettings');
  response = await invoke(router, 'POST /admin/api/settings', { user: admin, body: { store_name: 'AZA MARKET' } });
  assert.equal(calls.at(-1)[0], 'storeSettings');
  assert.equal(calls.at(-1)[1], 'updateSettings');
  assert.equal(calls.at(-1)[2].actorUserId, admin.id);

  const staff = { id: 3, role: 'staff', name: 'Staff', permissions: ['cash','pos','orders','scanner','inventory.read','customers.manage'] };

  const staffSettingsCalls = calls.filter(call => call[0] === 'storeSettings').length;
  response = await invoke(router, 'GET /admin/api/settings', { user: staff });
  assert.equal(response.statusCode, 403, 'staff cannot read central store settings');
  assert.equal(calls.filter(call => call[0] === 'storeSettings').length, staffSettingsCalls);

  response = await invoke(router, 'GET /admin/api/receipt-settings', { user: staff });
  assert.equal(response.statusCode, 200);
  assert.equal(calls.at(-1)[0], 'storeSettings');
  assert.equal(calls.at(-1)[1], 'getSettings');
  response = await invoke(router, 'GET /admin/api/notifications', { user: staff, query: { limit: '15', unread_only: 'true' } });
  assert.equal(response.statusCode, 200);
  assert.equal(calls.at(-1)[0], 'notifications');
  assert.equal(calls.at(-1)[1], 'listNotifications');
  assert.deepEqual(calls.at(-1)[2], staff.id);
  assert.deepEqual(calls.at(-1)[3], { limit: '15', unreadOnly: true });
  response = await invoke(router, 'POST /admin/api/notifications/:id/read', { user: staff, params: { id: '9' } });
  assert.equal(calls.at(-1)[1], 'markRead');
  assert.deepEqual(calls.at(-1).slice(2), ['9', staff.id]);
  response = await invoke(router, 'POST /admin/api/notifications/read-all', { user: staff });
  assert.equal(calls.at(-1)[1], 'markAllRead');
  assert.equal(calls.at(-1)[2], staff.id);

  response = await invoke(router, 'POST /admin/api/products', { user: admin, body: { nameAr: 'تفاح' } });
  assert.equal(response.statusCode, 201);
  assert.equal(calls.at(-1)[1], 'createProduct');
  assert.equal(calls.at(-1)[2].actorUserId, admin.id);

  response = await invoke(router, 'POST /admin/api/products/:id/active', {
    user: admin, params: { id: '5' }, body: { active: false }
  });
  assert.equal(calls.at(-1)[1], 'setProductActive');
  assert.equal(calls.at(-1)[4].actorUserId, admin.id);

  response = await invoke(router, 'POST /admin/api/categories/:id/active', {
    user: admin, params: { id: '2' }, body: { active: false }
  });
  assert.equal(calls.at(-1)[1], 'setCategoryActive');
  assert.equal(calls.at(-1)[4].actorUserId, admin.id);

  response = await invoke(router, 'POST /admin/api/inventory/reserve', {
    user: admin, body: { items: [{ productId: 1, quantity: 2 }] }
  });
  assert.equal(response.statusCode, 201);
  assert.equal(calls.at(-1)[3].actorUserId, admin.id);

  response = await invoke(router, 'GET /admin/api/orders', { user: staff, query: { status: 'NEW' } });
  assert.equal(response.statusCode, 200);
  assert.equal(calls.at(-1)[1], 'listAdminOrders');

  response = await invoke(router, 'GET /admin/api/orders/:id', { user: staff, params: { id: '12' } });
  assert.equal(calls.at(-1)[1], 'getAdminOrder');

  response = await invoke(router, 'GET /admin/api/inventory/levels', { user: staff, query: { low_stock_only: 'true' } });
  assert.equal(calls.at(-1)[1], 'listStockLevels');
  assert.equal(calls.at(-1)[2].lowStockOnly, true);

  response = await invoke(router, 'POST /admin/api/inventory/:id/adjust', {
    user: admin, params: { id: '1' }, body: { countedStock: 7.5, note: 'جرد فعلي' }
  });
  assert.equal(calls.at(-1)[1], 'adjustStockCount');
  assert.equal(calls.at(-1)[2], '1');
  assert.equal(calls.at(-1)[4].actorUserId, admin.id);

  response = await invoke(router, 'GET /admin/api/inventory/movements', { user: staff, query: { product_id: '1' } });
  assert.equal(calls.at(-1)[1], 'listMovements');

  response = await invoke(router, 'GET /admin/api/customers', { user: staff, query: { q: 'amina' } });
  assert.equal(calls.at(-1)[1], 'listCustomers');

  response = await invoke(router, 'GET /admin/api/pos/products', { user: staff, query: { q: '123456' } });
  assert.equal(response.statusCode, 200);
  assert.equal(calls.at(-1)[1], 'searchProducts');
  assert.equal(calls.at(-1)[2].query, '123456');

  response = await invoke(router, 'POST /admin/api/sales', {
    user: staff, body: { receiptNumber: 'AZA-POS-1', paid: 20, items: [{ productId: 1, quantity: 1 }], idempotency_key: '44444444-4444-4444-8444-444444444444' }
  });
  assert.equal(response.statusCode, 201);
  assert.equal(calls.at(-1)[1], 'createSale');
  assert.equal(calls.at(-1)[2].actorUserId, staff.id);

  response = await invoke(router, 'GET /admin/api/sales/:id', { user: staff, params: { id: '14' } });
  assert.equal(response.statusCode, 200);
  assert.equal(calls.at(-1)[1], 'getSale');
  assert.equal(calls.at(-1)[2], '14');

  response = await invoke(router, 'POST /admin/api/sales/:id/returns', { user: staff, params: { id: '14' }, body: { productId: 3, quantity: 1, reason: 'تالف', restock: false } });
  assert.equal(response.statusCode, 201);
  assert.equal(calls.at(-1)[1], 'returnSale');
  assert.equal(calls.at(-1)[2], '14');
  assert.equal(calls.at(-1)[3], 3);
  assert.equal(calls.at(-1)[5].actorUserId, staff.id);

  cashShiftOpen = false;
  const beforeClosedShiftSale = calls.length;
  response = await invoke(router, 'POST /admin/api/sales', { user: staff, body: { receiptNumber: 'NO-SHIFT', paid: 10, items: [{ productId: 1, quantity: 1 }], idempotency_key: '55555555-5555-4555-8555-555555555555' } });
  assert.equal(response.statusCode, 409, 'POS sale requires an open cash shift');
  assert.equal(calls.slice(beforeClosedShiftSale).some(call => call[0] === 'sales' && call[1] === 'createSale'), false);
  const beforeCashPaymentWithoutShift = calls.length;
  response = await invoke(router, 'POST /admin/api/suppliers/:id/payments', { user: admin, params: { id: '1' }, body: { amount: 5, method: 'cash' } });
  assert.equal(response.statusCode, 409, 'cash supplier payments require an open shift');
  response = await invoke(router, 'POST /admin/api/customers/:id/payments', { user: staff, params: { id: '7' }, body: { amount: 5, method: 'cash' } });
  assert.equal(response.statusCode, 409, 'cash customer payments require an open shift');
  response = await invoke(router, 'POST /admin/api/expenses', { user: admin, body: { title: 'مصروف نقدي', amount: 5, paymentMethod: 'cash' } });
  assert.equal(response.statusCode, 409, 'cash expenses require an open shift');
  response = await invoke(router, 'POST /admin/api/purchases', { user: admin, body: { supplierId: 1, reference: 'NO-CASH-SHIFT', paid: 5, paymentMethod: 'cash', items: [{ productId: 1, quantity: 1, unitCost: 5 }] } });
  assert.equal(response.statusCode, 409, 'cash purchase payments require an open shift');
  assert.equal(calls.slice(beforeCashPaymentWithoutShift).some(call => ['suppliers','customerPayments','expenses','purchases'].includes(call[0]) && ['recordPayment','createExpense','createPurchase'].includes(call[1])), false, 'cash-affecting repositories are not called without an open shift');
  cashShiftOpen = true;

  response = await invoke(router, 'GET /admin/api/suppliers/:id/payments', { user: admin, params: { id: '1' } });
  assert.equal(calls.at(-1)[1], 'listPayments');

  response = await invoke(router, 'POST /admin/api/suppliers/:id/payments', {
    user: admin, params: { id: '1' }, body: { amount: 25, method: 'cash' }
  });
  assert.equal(response.statusCode, 201);
  assert.equal(calls.at(-1)[1], 'recordPayment');
  assert.equal(calls.at(-1)[2], '1');
  assert.equal(calls.at(-1)[3].actorUserId, admin.id);
  assert.equal(calls.at(-1)[3].cashSessionId, 9, 'cash supplier payments are tied to the open shift');

  response = await invoke(router, 'GET /admin/api/suppliers/:id/payments', { user: admin, params: { id: '1' } });
  assert.equal(calls.at(-1)[1], 'listPayments');

  response = await invoke(router, 'GET /admin/api/purchases/:id', { user: admin, params: { id: '8' } });
  assert.equal(calls.at(-1)[1], 'getPurchase');

  const beforeStockAdjustment = calls.length;
  response = await invoke(router, 'POST /admin/api/inventory/:id/adjust', {
    user: staff, params: { id: '1' }, body: { countedStock: 10, note: 'محاولة موظف' }
  });
  assert.equal(response.statusCode, 403);
  assert.equal(calls.length, beforeStockAdjustment, 'staff without inventory.adjust cannot alter stock counts');

  const deniedProducts = await invoke(router, 'GET /admin/api/products', { user: staff });
  assert.equal(deniedProducts.statusCode, 403, 'POS staff cannot access product administration');
  const productManager = { id: 5, role: 'staff', name: 'Product Manager', permissions: ['products.manage'] };
  response = await invoke(router, 'GET /admin/api/products', { user: productManager, query: {} });
  assert.equal(response.statusCode, 200, 'product permission grants product API access');
  const stockManager = { id: 6, role: 'staff', name: 'Stock Manager', permissions: ['inventory.adjust'] };
  response = await invoke(router, 'POST /admin/api/inventory/:id/adjust', { user: stockManager, params: { id: '1' }, body: { countedStock: 9, note: 'جرد' } });
  assert.equal(response.statusCode, 200, 'inventory.adjust grants stock adjustment');

  response = await invoke(router, 'POST /admin/api/purchases', {
    user: admin, body: { supplierId: 1, reference: 'PO-1', items: [{ productId: 1, quantity: 3, unitCost: 4 }] }
  });
  assert.equal(response.statusCode, 201);
  assert.equal(calls.at(-1)[2].actorUserId, admin.id);

  response = await invoke(router, 'POST /admin/api/purchases', {
    user: admin, body: { supplierId: 1, reference: 'PO-CASH', paid: 3, paymentMethod: 'cash', items: [{ productId: 1, quantity: 1, unitCost: 3 }] }
  });
  assert.equal(response.statusCode, 201);
  assert.equal(calls.at(-1)[2].cashSessionId, 9, 'cash paid at purchase receipt is tied to the open shift');

  response = await invoke(router, 'POST /admin/api/purchases/:id', { user: admin, params: { id: '8' }, body: { supplierId: 1, reference: 'PO-EDIT', items: [{ productId: 1, quantity: 2, unitCost: 3 }] } });
  assert.equal(calls.at(-1)[1], 'updateDraft');
  assert.equal(calls.at(-1)[2], '8');
  assert.equal(calls.at(-1)[3].actorUserId, admin.id);

  response = await invoke(router, 'POST /admin/api/purchases/:id/receive', {
    user: admin, params: { id: '8' }
  });
  assert.equal(calls.at(-1)[1], 'receiveDraft');
  assert.equal(calls.at(-1)[3], admin.id);

  response = await invoke(router, 'POST /admin/api/customers/:id/payments', {
    user: staff, params: { id: '7' }, body: { amount: 30, method: 'cash' }
  });
  assert.equal(response.statusCode, 201);
  assert.equal(calls.at(-1)[3].cashSessionId, 9, 'cash customer payments are tied to the open shift');

  response = await invoke(router, 'POST /admin/api/expenses', {
    user: admin, body: { title: 'كهرباء', amount: 120 }
  });
  assert.equal(response.statusCode, 201);
  assert.equal(calls.at(-1)[2].actorUserId, admin.id);
  response = await invoke(router, 'POST /admin/api/expenses', {
    user: admin, body: { title: 'شراء نقدي', amount: 15, payment_method: 'cash' }
  });
  assert.equal(response.statusCode, 201);
  assert.equal(calls.at(-1)[2].cashSessionId, 9, 'cash expenses are tied to the open shift');

  response = await invoke(router, 'GET /admin/api/reports/summary', { user: admin, query: { from: '2026-12-01' } });
  assert.equal(response.statusCode, 200);
  assert.equal(calls.at(-1)[1], 'summary');

  response = await invoke(router, 'GET /admin/api/products/:id', { user: admin, params: { id: '5' } });
  assert.equal(response.statusCode, 200);
  assert.equal(calls.at(-1)[1], 'getProduct');

  response = await invoke(router, 'GET /admin/api/categories', { user: admin, query: { include_inactive: 'true' } });
  assert.equal(response.statusCode, 200);
  assert.equal(calls.at(-1)[1], 'listCategories');
  assert.equal(calls.at(-1)[2].includeInactive, true);

  response = await invoke(router, 'GET /admin/api/employees', { user: admin, query: { q: 'staff' } });
  assert.equal(calls.at(-1)[1], 'listStaff');
  response = await invoke(router, 'POST /admin/api/employees', { user: admin, body: { name: 'New Staff', email: 'new@example.com', phone: '+212600000001', password: 'long-secure-password', role: 'staff', permissions: ['orders','scanner'] } });
  assert.equal(response.statusCode, 201);
  assert.equal(calls.at(-1)[0], 'authService');
  assert.equal(calls.at(-1)[1], 'createStaff');
  assert.equal(calls.at(-1)[2].actorUserId, admin.id);
  assert.deepEqual(calls.at(-1)[2].permissions, ['orders','scanner']);
  response = await invoke(router, 'POST /admin/api/employees/:id', { user: admin, params: { id: '8' }, body: { name: 'Updated Staff', phone: '+212600000002', role: 'staff', permissions: ['inventory.read'] } });
  assert.equal(calls.at(-1)[1], 'updateStaff');
  assert.equal(calls.at(-1)[3].actorUserId, admin.id);
  assert.deepEqual(calls.at(-1)[3].permissions, ['inventory.read']);
  response = await invoke(router, 'POST /admin/api/employees/:id/deactivate', { user: admin, params: { id: '8' } });
  assert.equal(calls.at(-1)[1], 'deactivateStaff');
  assert.equal(calls.at(-1)[3], admin.id);
  const beforeAuditRead = calls.length;
  response = await invoke(router, 'GET /admin/api/audit', { user: staff });
  assert.equal(response.statusCode, 403);
  assert.equal(calls.length, beforeAuditRead);
  response = await invoke(router, 'GET /admin/api/employees/:id/sessions', { user: admin, params: { id: '8' }, session: { rawToken: 'current-session-token-1234567890' } });
  assert.equal(calls.at(-2)[0], 'users');
  assert.equal(calls.at(-2)[1], 'getUserById');
  assert.equal(calls.at(-1)[0], 'authService');
  assert.equal(calls.at(-1)[1], 'listUserSessions');
  response = await invoke(router, 'POST /admin/api/employees/:id/sessions/revoke', { user: admin, params: { id: '8' } });
  assert.equal(calls.at(-1)[0], 'audit');
  assert.equal(calls.at(-1)[1], 'record');
  assert.equal(calls.at(-2)[0], 'authService');
  assert.equal(calls.at(-2)[1], 'revokeAllSessions');
  response = await invoke(router, 'POST /admin/api/employees/:id/password', { user: admin, params: { id: '8' }, body: { newPassword: 'a sufficiently long password' } });
  assert.equal(calls.at(-2)[0], 'users');
  assert.equal(calls.at(-2)[1], 'getUserById');
  assert.equal(calls.at(-1)[0], 'authService');
  assert.equal(calls.at(-1)[1], 'adminResetPassword');

  const beforeEmployeeRead = calls.length;
  response = await invoke(router, 'GET /admin/api/employees', { user: staff });
  assert.equal(response.statusCode, 403);
  assert.equal(calls.length, beforeEmployeeRead);
  const before = calls.length;
  response = await invoke(router, 'POST /admin/api/products', { user: staff, body: {} });
  assert.equal(response.statusCode, 403);
  assert.equal(calls.length, before, 'staff cannot access admin-only catalog changes');

  const beforeProtectedWrites = calls.length;
  response = await invoke(router, 'POST /admin/api/purchases', {
    user: staff, body: { supplierId: 1, reference: 'STAFF-MUST-NOT-CREATE', items: [] }
  });
  assert.equal(response.statusCode, 403);
  assert.equal(calls.length, beforeProtectedWrites, 'staff cannot create supplier purchases');

  response = await invoke(router, 'POST /admin/api/purchases/:id', {
    user: staff, params: { id: '8' }, body: { supplierId: 1, reference: 'STAFF-MUST-NOT-EDIT', items: [] }
  });
  assert.equal(response.statusCode, 403);
  assert.equal(calls.length, beforeProtectedWrites, 'staff cannot edit purchase drafts');

  response = await invoke(router, 'POST /admin/api/suppliers/:id/payments', {
    user: staff, params: { id: '1' }, body: { amount: 1 }
  });
  assert.equal(response.statusCode, 403);
  assert.equal(calls.length, beforeProtectedWrites, 'staff cannot record supplier payments');

  const beforeCustomerLookup = calls.length;
  response = await invoke(router, 'GET /admin/api/pos/products', { user: { id: 4, role: 'customer' }, query: { q: '123' } });
  assert.equal(response.statusCode, 403);
  assert.equal(calls.length, beforeCustomerLookup, 'customers cannot use cashier product lookup');

  response = await invoke(router, 'POST /admin/api/sales', { user: { id: 4, role: 'customer' }, body: {} });
  assert.equal(response.statusCode, 403);
  assert.equal(calls.length, before, 'customers cannot access POS');
  response = await invoke(router, 'POST /admin/api/sales/:id/returns', { user: { id: 4, role: 'customer' }, params: { id: '14' }, body: { productId: 3, quantity: 1 } });
  assert.equal(response.statusCode, 403);
  assert.equal(calls.length, before, 'customers cannot record staff returns');

  response = await invoke(router, 'GET /admin/api/cash/open', { user: staff });
  assert.equal(calls.at(-1)[1], 'getOpenSession');
  response = await invoke(router, 'POST /admin/api/cash/open', { user: staff, body: { openingCash: 100 } });
  assert.equal(response.statusCode, 201);
  assert.equal(calls.at(-1)[1], 'openSession');
  assert.equal(calls.at(-1)[2].actorUserId, staff.id);
  response = await invoke(router, 'POST /admin/api/cash/movements', { user: staff, body: { sessionId: 4, direction: 'out', amount: 10, reason: 'شراء لوازم' } });
  assert.equal(calls.at(-1)[1], 'recordMovement');
  assert.equal(calls.at(-1)[2].actorUserId, staff.id);
  response = await invoke(router, 'POST /admin/api/cash/:id/close', { user: staff, params: { id: '4' }, body: { countedCash: 90 } });
  assert.equal(calls.at(-1)[1], 'closeSession');
  assert.equal(calls.at(-1)[2].sessionId, '4');
  response = await invoke(router, 'GET /admin/api/cash/sessions', { user: staff });
  assert.equal(response.statusCode, 403, 'staff cannot browse all cash session history');

  console.log('PASS PostgreSQL operations API authorization and actor tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
