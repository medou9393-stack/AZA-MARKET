'use strict';

/**
 * Isolated PostgreSQL operations API. Mount only behind the PostgreSQL session
 * middleware and CSRF guard; never mount beside SQLite-backed admin handlers.
 */
function createPostgresOperationsRouter({
  express, catalog, inventory, orders, users, authService, audit, sales, suppliers, purchases, customerPayments,
  expenses, reports, cashRegister, notifications, storeSettings, coupons, requireStaff, requireAdmin, requirePermission
} = {}) {
  if (!express || typeof express.Router !== 'function') throw new TypeError('Express is required');
  const required = { catalog, inventory, orders, users, authService, audit, sales, suppliers, purchases, customerPayments, expenses, reports, cashRegister, notifications, storeSettings, coupons, audit };
  for (const [name, value] of Object.entries(required)) {
    if (!value) throw new TypeError('Missing PostgreSQL ' + name + ' repository');
  }
  if (typeof requireStaff !== 'function' || typeof requireAdmin !== 'function' || typeof requirePermission !== 'function') {
    throw new TypeError('Staff and admin authorization middleware are required');
  }
  const router = express.Router();
  const asyncRoute = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
  const adminGet = (path, handler) => router.get(path, requireAdmin, asyncRoute(handler));
  const adminPost = (path, handler) => router.post(path, requireAdmin, asyncRoute(handler));
  const staffGet = (path, handler) => router.get(path, requireStaff, asyncRoute(handler));
  const staffPost = (path, handler) => router.post(path, requireStaff, asyncRoute(handler));
  const permGet = (permission, path, handler) => router.get(path, requirePermission(permission), asyncRoute(handler));
  const permPost = (permission, path, handler) => router.post(path, requirePermission(permission), asyncRoute(handler));
  const actor = req => ({ actorUserId: req.user.id });
  const send = (res, data, status = 200) => res.status(status).json({ ok: true, data });
  const openCashSession = async res => {
    const session = await cashRegister.getOpenSession();
    if (!session) {
      res.status(409).json({ ok: false, error: 'Open a cash register shift before recording cash movements' });
      return null;
    }
    return session;
  };

  permGet('cash', '/admin/api/cash/open', async (_req, res) => send(res, await cashRegister.getOpenSession()));
  permPost('cash', '/admin/api/cash/open', async (req, res) => send(res, await cashRegister.openSession({ openingCash: req.body?.openingCash, ...actor(req) }), 201));
  permPost('cash', '/admin/api/cash/movements', async (req, res) => send(res, await cashRegister.recordMovement({ ...req.body, ...actor(req) }), 201));
  permGet('cash', '/admin/api/cash/:id/movements', async (req, res) => send(res, await cashRegister.listMovements(req.params.id)));
  permPost('cash', '/admin/api/cash/:id/close', async (req, res) => send(res, await cashRegister.closeSession({ sessionId: req.params.id, countedCash: req.body?.countedCash, ...actor(req) })));
  adminGet('/admin/api/cash/sessions', async (_req, res) => send(res, await cashRegister.listSessions()));

  adminGet('/admin/api/audit', async (req, res) => send(res, await audit.list({ actorUserId: req.query.actor_id || null, action: req.query.action || null, entityType: req.query.entity_type || null, query: req.query.q || '', limit: req.query.limit })));

  adminGet('/admin/api/settings', async (_req, res) => send(res, await storeSettings.getSettings()));
  staffGet('/admin/api/receipt-settings', async (_req, res) => {
    const settings = await storeSettings.getSettings();
    return send(res, {
      store_name: settings.store_name, store_phone: settings.store_phone,
      store_address: settings.store_address, invoice_footer: settings.invoice_footer
    });
  });
  adminPost('/admin/api/settings', async (req, res) => {
    try { return send(res, await storeSettings.updateSettings({ ...(req.body || {}), actorUserId: req.user.id })); }
    catch (error) { if (error?.status === 400) return res.status(400).json({ ok: false, error: error.message }); throw error; }
  });

  staffGet('/admin/api/notifications', async (req, res) => send(res, await notifications.listNotifications(req.user.id, {
    limit: req.query.limit, unreadOnly: req.query.unread_only === 'true'
  })));
  staffPost('/admin/api/notifications/:id/read', async (req, res) => send(res, await notifications.markRead(req.params.id, req.user.id)));
  staffPost('/admin/api/notifications/read-all', async (req, res) => send(res, await notifications.markAllRead(req.user.id)));

  // Employee accounts retain the existing admin/staff role model.
  adminGet('/admin/api/employees', async (req, res) => send(res, await users.listStaff({ query: req.query.q || '', limit: req.query.limit })));
  adminGet('/admin/api/employees/:id/sessions', async (req, res) => {
    const employee = await users.getUserById(req.params.id);
    if (!employee || !['staff','admin'].includes(employee.role)) return res.status(404).json({ ok: false, error: 'الموظف غير موجود' });
    return send(res, await authService.listUserSessions(employee.id, req.session?.rawToken));
  });
  adminPost('/admin/api/employees/:id/sessions/revoke', async (req, res) => {
    const employee = await users.getUserById(req.params.id);
    if (!employee || !['staff','admin'].includes(employee.role)) return res.status(404).json({ ok: false, error: 'الموظف غير موجود' });
    const result = await authService.revokeAllSessions(employee.id, req.user.id);
    await audit.record({ actorUserId: req.user.id, action: 'staff.sessions_revoked', entityType: 'user', entityId: employee.id, details: result });
    return send(res, result);
  });
  adminPost('/admin/api/employees/:id/password', async (req, res) => {
    try {
      const employee = await users.getUserById(req.params.id);
      if (!employee || !['staff','admin'].includes(employee.role) || !employee.active) return res.status(404).json({ ok: false, error: 'الموظف غير موجود أو غير نشط' });
      const result = await authService.adminResetPassword(employee.id, req.body?.newPassword, req.user.id);
      if (!result.changed) return res.status(404).json({ ok: false, error: 'الموظف غير موجود أو غير نشط' });
      return send(res, result);
    } catch (error) {
      if (error instanceof TypeError) return res.status(400).json({ ok: false, error: error.message });
      throw error;
    }
  });
  adminPost('/admin/api/employees', async (req, res) => {
    try {
      const data = await authService.createStaff({ ...(req.body || {}), actorUserId: req.user.id });
      return send(res, data, 201);
    } catch (error) {
      if (error?.code === '23505') return res.status(409).json({ ok: false, error: 'البريد الإلكتروني مسجل بالفعل' });
      if (error instanceof TypeError) return res.status(400).json({ ok: false, error: error.message });
      throw error;
    }
  });
  adminPost('/admin/api/employees/:id', async (req, res) => {
    try {
      const employee = await users.updateStaff(req.params.id, { ...(req.body || {}), actorUserId: req.user.id });
      if (!employee) return res.status(404).json({ ok: false, error: 'الموظف غير موجود أو غير نشط' });
      return send(res, employee);
    } catch (error) {
      if (error?.message === 'LAST_ACTIVE_ADMIN') return res.status(409).json({ ok: false, error: 'يجب الاحتفاظ بمسؤول نشط واحد على الأقل' });
      if (error instanceof TypeError) return res.status(400).json({ ok: false, error: error.message });
      throw error;
    }
  });
  adminPost('/admin/api/employees/:id/deactivate', async (req, res) => {
    try {
      const deactivated = await users.deactivateStaff(req.params.id, req.user.id);
      if (!deactivated) return res.status(404).json({ ok: false, error: 'الموظف غير موجود أو غير نشط' });
      return send(res, { deactivated: true });
    } catch (error) {
      if (error?.message === 'LAST_ACTIVE_ADMIN') return res.status(409).json({ ok: false, error: 'يجب الاحتفاظ بمسؤول نشط واحد على الأقل' });
      if (error instanceof TypeError) return res.status(400).json({ ok: false, error: error.message });
      throw error;
    }
  });

  // Catalog and stock are deliberately separate: catalog writes never accept stock.
  permGet('products.manage', '/admin/api/products', async (req, res) => send(res, await catalog.listProducts({
    query: req.query.q || '', categoryId: req.query.category_id || null,
    active: req.query.active === 'true' ? true : req.query.active === 'false' ? false : null,
    limit: req.query.limit
  })));
  permGet('products.manage', '/admin/api/products/:id', async (req, res) => {
    const product = await catalog.getProduct(req.params.id);
    if (!product) return res.status(404).json({ ok: false, error: 'Product not found' });
    return send(res, product);
  });
  permGet('categories.manage', '/admin/api/categories', async (req, res) => send(res, await catalog.listCategories({
    includeInactive: req.query.include_inactive !== 'false'
  })));
  permPost('products.manage', '/admin/api/products', async (req, res) => send(res, await catalog.createProduct({ ...(req.body || {}), ...actor(req) }), 201));
  permPost('products.manage', '/admin/api/products/:id', async (req, res) => send(res, await catalog.updateProduct(req.params.id, { ...(req.body || {}), ...actor(req) })));
  permPost('products.manage', '/admin/api/products/:id/active', async (req, res) => send(res, await catalog.setProductActive(req.params.id, req.body?.active === true, actor(req))));
  permPost('categories.manage', '/admin/api/categories', async (req, res) => send(res, await catalog.createCategory({ ...(req.body || {}), ...actor(req) }), 201));
  permPost('categories.manage', '/admin/api/categories/:id', async (req, res) => send(res, await catalog.updateCategory(req.params.id, { ...(req.body || {}), ...actor(req) })));
  permPost('categories.manage', '/admin/api/categories/:id/active', async (req, res) => send(res, await catalog.setCategoryActive(req.params.id, req.body?.active === true, actor(req))));

  permPost('inventory.adjust', '/admin/api/inventory/reserve', async (req, res) => send(res, await inventory.reserveItems(req.body?.items, {
    ...actor(req), referenceType: req.body?.referenceType || 'manual', referenceId: req.body?.referenceId ?? null,
    note: req.body?.note || 'حجز مخزون إداري'
  }), 201));
  permPost('inventory.adjust', '/admin/api/inventory/release', async (req, res) => send(res, await inventory.releaseItems(req.body?.items, {
    ...actor(req), referenceType: req.body?.referenceType || 'manual', referenceId: req.body?.referenceId ?? null,
    note: req.body?.note || 'تحرير مخزون إداري'
  })));
  permPost('inventory.adjust', '/admin/api/inventory/fulfill', async (req, res) => send(res, await inventory.fulfillItems(req.body?.items, {
    ...actor(req), referenceType: req.body?.referenceType || 'manual', referenceId: req.body?.referenceId ?? null,
    note: req.body?.note || 'صرف مخزون إداري'
  })));

  permGet('orders', '/admin/api/orders', async (req, res) => send(res, await orders.listAdminOrders({
    status: req.query.status || null, limit: req.query.limit
  })));
  permGet('orders', '/admin/api/orders/:id', async (req, res) => {
    const order = await orders.getAdminOrder(req.params.id);
    if (!order) return res.status(404).json({ ok: false, error: 'Order not found' });
    return send(res, order);
  });
  permGet('inventory.read', '/admin/api/inventory/levels', async (req, res) => send(res, await inventory.listStockLevels({
    lowStockOnly: req.query.low_stock_only === 'true', limit: req.query.limit
  })));
  permPost('inventory.adjust', '/admin/api/inventory/:id/adjust', async (req, res) => send(res, await inventory.adjustStockCount(
    req.params.id, req.body?.countedStock, { note: req.body?.note, actorUserId: req.user.id }
  )));
  permGet('inventory.read', '/admin/api/inventory/movements', async (req, res) => send(res, await inventory.listMovements({
    productId: req.query.product_id || null, limit: req.query.limit
  })));
  permGet('customers.manage', '/admin/api/customers', async (req, res) => send(res, await users.listCustomers({
    query: req.query.q || '', limit: req.query.limit
  })));

  // Cashier lookup exposes active products and available stock to staff.
  permGet('pos', '/admin/api/pos/products', async (req, res) => send(res, await catalog.searchProducts({
    query: req.query.q || '', limit: req.query.limit || 20
  })));

  // POS is available to staff, but pricing and stock snapshots are repository-derived.
  permGet('pos', '/admin/api/sales', async (req, res) => send(res, await sales.listSales({
    from: req.query.from || null, to: req.query.to || null,
    status: req.query.status || null, limit: req.query.limit
  })));
  permPost('pos', '/admin/api/sales', async (req, res) => {
    if (!req.body?.idempotencyKey && !req.body?.idempotency_key) {
      return res.status(400).json({ ok: false, error: 'A POS idempotency key is required' });
    }
    const session = await cashRegister.getOpenSession();
    if (!session) return res.status(409).json({ ok: false, error: 'Open a cash register shift before recording sales' });
    const sale = await sales.createSale({ ...(req.body || {}), cashSessionId: session.id, ...actor(req) });
    return send(res, sale, sale.replayed ? 200 : 201);
  });
  permGet('pos', '/admin/api/sales/:id', async (req, res) => {
    const sale = await sales.getSale(req.params.id);
    if (!sale) return res.status(404).json({ ok: false, error: 'Sale not found' });
    return send(res, sale);
  });
  permPost('pos', '/admin/api/sales/:id/returns', async (req, res) => {
    const session = await cashRegister.getOpenSession();
    if (!session) return res.status(409).json({ ok: false, error: 'Open a cash register shift before recording cash returns' });
    return send(res, await sales.returnSale(
      req.params.id, req.body?.productId, req.body?.quantity,
      { restock: req.body?.restock !== false, reason: req.body?.reason || '', refundMethod: req.body?.refundMethod || req.body?.refund_method || 'unknown', cashSessionId: session.id, actorUserId: req.user.id }
    ), 201);
  });

  permGet('suppliers.manage', '/admin/api/suppliers', async (req, res) => send(res, await suppliers.listSuppliers({ includeInactive: true, limit: req.query.limit })));
  permPost('suppliers.manage', '/admin/api/suppliers', async (req, res) => send(res, await suppliers.createSupplier({ ...(req.body || {}), ...actor(req) }), 201));
  permPost('suppliers.manage', '/admin/api/suppliers/:id', async (req, res) => send(res, await suppliers.updateSupplier(req.params.id, { ...(req.body || {}), ...actor(req) })));
  permGet('suppliers.manage', '/admin/api/suppliers/:id/payments', async (req, res) => send(res, await suppliers.listPayments(req.params.id, { limit: req.query?.limit })));
  permPost('suppliers.manage', '/admin/api/suppliers/:id/payments', async (req, res) => {
    const body = req.body || {};
    const method = String(body.method || 'cash').trim().toLowerCase();
    const session = method === 'cash' ? await openCashSession(res) : null;
    if (method === 'cash' && !session) return;
    return send(res, await suppliers.recordPayment(req.params.id, { ...body, ...(session ? { cashSessionId: session.id } : {}), ...actor(req) }), 201);
  });

  permGet('purchases.manage', '/admin/api/purchases/:id', async (req, res) => {
    const purchase = await purchases.getPurchase(req.params.id);
    if (!purchase) return res.status(404).json({ ok: false, error: 'Purchase not found' });
    return send(res, purchase);
  });
  permGet('purchases.manage', '/admin/api/purchases', async (req, res) => send(res, await purchases.listPurchases({
    supplierId: req.query?.supplier_id || null, status: req.query?.status || null, limit: req.query?.limit
  })));
  permPost('purchases.manage', '/admin/api/purchases', async (req, res) => {
    const body = req.body || {};
    const paid = Number(body.paid || 0);
    const method = String(body.paymentMethod || body.payment_method || 'cash').trim().toLowerCase();
    const session = body.status !== 'draft' && paid > 0 && method === 'cash' ? await openCashSession(res) : null;
    if (body.status !== 'draft' && paid > 0 && method === 'cash' && !session) return;
    return send(res, await purchases.createPurchase({ ...body, ...(session ? { cashSessionId: session.id } : {}), ...actor(req) }), 201);
  });
  permPost('purchases.manage', '/admin/api/purchases/:id', async (req, res) => send(res, await purchases.updateDraft(req.params.id, { ...(req.body || {}), ...actor(req) })));
  permPost('purchases.manage', '/admin/api/purchases/:id/receive', async (req, res) => send(res, await purchases.receiveDraft(req.params.id, req.user.id)));

  permPost('customers.manage', '/admin/api/customers/:id/charges', async (req, res) => send(res, await customerPayments.recordCharge(req.params.id, { ...(req.body || {}), ...actor(req) }), 201));
  permPost('customers.manage', '/admin/api/customers/:id/payments', async (req, res) => {
    const body = req.body || {};
    const method = String(body.method || 'cash').trim().toLowerCase();
    const session = method === 'cash' ? await openCashSession(res) : null;
    if (method === 'cash' && !session) return;
    return send(res, await customerPayments.recordPayment(req.params.id, { ...body, ...(session ? { cashSessionId: session.id } : {}), ...actor(req) }), 201);
  });
  permGet('customers.manage', '/admin/api/customers/:id/payments', async (req, res) => send(res, await customerPayments.listPayments(req.params.id, { limit: req.query.limit })));

  permGet('expenses.manage', '/admin/api/expenses', async (req, res) => send(res, await expenses.listExpenses({
    from: req.query.from || null, to: req.query.to || null,
    category: req.query.category || null, limit: req.query.limit
  })));
  permPost('expenses.manage', '/admin/api/expenses', async (req, res) => {
    const body = req.body || {};
    const method = String(body.paymentMethod || body.payment_method || 'unknown').trim().toLowerCase();
    const session = method === 'cash' ? await openCashSession(res) : null;
    if (method === 'cash' && !session) return;
    return send(res, await expenses.createExpense({ ...body, ...(session ? { cashSessionId: session.id } : {}), ...actor(req) }), 201);
  });
  permGet('coupons.manage', '/admin/api/coupons', async (_req, res) => send(res, await coupons.listCoupons({ includeInactive: true })));
  permPost('coupons.manage', '/admin/api/coupons', async (req, res) => send(res, await coupons.createCoupon({ ...(req.body || {}), ...actor(req) }), 201));
  permPost('coupons.manage', '/admin/api/coupons/:id', async (req, res) => send(res, await coupons.updateCoupon(req.params.id, { ...(req.body || {}), ...actor(req) })));
  permPost('coupons.manage', '/admin/api/coupons/:id/active', async (req, res) => send(res, await coupons.setCouponActive(req.params.id, req.body?.active === true, actor(req))));

  permGet('reports.view', '/admin/api/reports/summary', async (req, res) => send(res, await reports.summary({ from: req.query.from || null, to: req.query.to || null })));
  permGet('reports.view', '/admin/api/reports/daily', async (req, res) => send(res, await reports.daily({ from: req.query.from || null, to: req.query.to || null })));
  permGet('reports.view', '/admin/api/reports/top-products', async (req, res) => send(res, await reports.topProducts({ from: req.query.from || null, to: req.query.to || null, limit: req.query.limit })));
  permGet('reports.view', '/admin/api/reports/categories', async (req, res) => send(res, await reports.byCategory({ from: req.query.from || null, to: req.query.to || null })));

  return router;
}

module.exports = { createPostgresOperationsRouter };
