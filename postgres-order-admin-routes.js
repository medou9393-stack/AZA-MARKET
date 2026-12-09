'use strict';

function createPostgresOrderAdminRouter({ express, orders, requireStaff } = {}) {
  if (!express || typeof express.Router !== 'function') throw new TypeError('Express is required');
  if (!orders || typeof orders.updatePicking !== 'function' ||
      typeof orders.confirmOrder !== 'function' || typeof orders.advanceOrder !== 'function') {
    throw new TypeError('A PostgreSQL orders repository is required');
  }
  if (typeof requireStaff !== 'function') throw new TypeError('Staff authorization middleware is required');

  const router = express.Router();
  const asyncRoute = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

  router.post('/admin/picking/:id', requireStaff, asyncRoute(async (req, res) => {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    await orders.updatePicking(req.params.id, rows, req.user.name, req.user.id);
    return res.redirect('/admin/picking/' + encodeURIComponent(req.params.id) + '?saved=1');
  }));

  router.post('/admin/orders/:id/confirm', requireStaff, asyncRoute(async (req, res) => {
    await orders.confirmOrder(req.params.id, req.user.name, req.user.id);
    return res.redirect('/admin/orders/' + encodeURIComponent(req.params.id) + '?confirmed=1');
  }));

  router.post('/admin/orders/:id/advance', requireStaff, asyncRoute(async (req, res) => {
    await orders.advanceOrder(req.params.id, req.user.name, req.user.id);
    return res.redirect('/admin/orders/' + encodeURIComponent(req.params.id) + '?updated=1');
  }));

  return router;
}

module.exports = { createPostgresOrderAdminRouter };
