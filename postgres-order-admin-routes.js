'use strict';

const { verifyOrderToken } = require('./qr');

function createPostgresOrderAdminRouter({ express, orders, requireStaff, requirePermission } = {}) {
  if (!express || typeof express.Router !== 'function') throw new TypeError('Express is required');
  if (!orders || typeof orders.updatePicking !== 'function' ||
      typeof orders.confirmOrder !== 'function' || typeof orders.advanceOrder !== 'function') {
    throw new TypeError('A PostgreSQL orders repository is required');
  }
  if (typeof requireStaff !== 'function' || typeof requirePermission !== 'function') throw new TypeError('Staff permission middleware is required');

  const router = express.Router();
  const asyncRoute = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

  router.post('/admin/picking/:id', requirePermission('orders'), asyncRoute(async (req, res) => {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const result = await orders.updatePicking(req.params.id, rows, req.user.name, req.user.id);
    if (req.headers?.accept?.includes('application/json')) return res.json({ ok: true, data: result });
    return res.redirect('/admin/picking/' + encodeURIComponent(req.params.id) + '?saved=1');
  }));

  router.post('/admin/orders/:id/confirm', requirePermission('orders'), asyncRoute(async (req, res) => {
    const result = await orders.confirmOrder(req.params.id, req.user.name, req.user.id);
    if (req.headers?.accept?.includes('application/json')) return res.json({ ok: true, data: result });
    return res.redirect('/admin/orders/' + encodeURIComponent(req.params.id) + '?confirmed=1');
  }));

  router.post('/admin/orders/:id/advance', requirePermission('orders'), asyncRoute(async (req, res) => {
    const result = await orders.advanceOrder(req.params.id, req.user.name, req.user.id);
    if (req.headers?.accept?.includes('application/json')) return res.json({ ok: true, data: result });
    return res.redirect('/admin/orders/' + encodeURIComponent(req.params.id) + '?updated=1');
  }));

  // A scanned QR is accepted only when its signature, embedded order id, and
  // exact stored token all match. It can complete delivery only at handover.
  router.post('/admin/api/orders/scan', requirePermission('scanner'), asyncRoute(async (req, res) => {
    const token = String(req.body?.token || '').trim();
    const decoded = verifyOrderToken(token);
    if (!decoded) return res.status(400).json({ ok: false, error: 'Invalid QR code' });
    const result = await orders.getAdminOrder(decoded.orderId);
    if (!result || result.order.qr_token !== token) {
      return res.status(404).json({ ok: false, error: 'QR code does not match an active order' });
    }
    const { order } = result;
    const handoverReady = order.fulfillment === 'pickup'
      ? order.status === 'READY_FOR_PICKUP'
      : order.fulfillment === 'delivery' && order.status === 'OUT_FOR_DELIVERY';
    if (!handoverReady) {
      return res.status(409).json({ ok: false, error: 'Order is not ready for QR handover' });
    }
    if (['pending', 'rejected'].includes(order.customer_approval_status)) {
      return res.status(409).json({ ok: false, error: 'Customer approval is required before QR handover' });
    }
    const updated = await orders.advanceOrder(order.id, req.user.name, req.user.id);
    return res.json({ ok: true, data: updated });
  }));

  return router;
}

module.exports = { createPostgresOrderAdminRouter };
