'use strict';

const { randomBytes } = require('node:crypto');
const { CASH_AT_HANDOVER_ONLY, isCashAtHandoverOrder } = require('./storefront-payment');

function createPostgresOrderPublicRouter({
  express,
  orders,
  requireAuth,
  authRateLimit = (_req, _res, next) => next(),
  createOrderNumber = () => 'AZA-' + Date.now().toString(36).toUpperCase() + '-' + randomBytes(4).toString('hex').toUpperCase()
} = {}) {
  if (!express || typeof express.Router !== 'function') throw new TypeError('Express is required');
  if (!orders || typeof orders.createOrder !== 'function' || typeof orders.getOrderForTracking !== 'function') {
    throw new TypeError('A PostgreSQL orders repository is required');
  }
  if (typeof requireAuth !== 'function') throw new TypeError('Authentication middleware is required');

  const router = express.Router();
  const asyncRoute = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

  router.get('/track', (_req, res) => res.render('track', {
    title: 'تتبع الطلب', order: null, items: [], events: [], error: null
  }));

  router.post('/track', authRateLimit, asyncRoute(async (req, res) => {
    const result = await orders.getOrderForTracking(req.body?.order_number, req.body?.phone);
    if (!result) return res.render('track', {
      title: 'تتبع الطلب', order: null, items: [], events: [],
      error: 'لم نعثر على طلب بهذه المعلومات.'
    });
    return res.render('track', {
      title: 'تتبع الطلب', order: result.order, items: result.items,
      events: result.events, error: null
    });
  }));

  router.post('/api/coupons/validate', requireAuth, asyncRoute(async (req, res) => {
    if (typeof orders.validateCoupon !== 'function') return res.status(501).json({ error: 'الكوبونات غير متاحة' });
    const result = await orders.validateCoupon({
      code: req.body?.code, items: req.body?.items, userId: req.user.id
    });
    return res.json(result);
  }));

  router.post('/api/orders', requireAuth, asyncRoute(async (req, res) => {
    const user = req.user;
    if (!user || !user.id) return res.status(401).json({ error: 'يجب تسجيل الدخول لإتمام الطلب.' });
    if (!isCashAtHandoverOrder(req.body)) return res.status(400).json({ error: CASH_AT_HANDOVER_ONLY });
    const order = await orders.createOrder({
      orderNumber: createOrderNumber(),
      userId: user.id,
      actorUserId: user.id,
      customerName: user.name,
      phone: user.phone,
      address: req.body?.address,
      fulfillment: req.body?.fulfillment,
      notes: req.body?.notes,
      items: req.body?.items,
      couponCode: req.body?.coupon_code
    });
    return res.status(201).json({ ...order, tracking_url: '/track' });
  }));

  return router;
}

module.exports = { createPostgresOrderPublicRouter };
