'use strict';

function createPostgresAccountRouter({
  express,
  orders,
  notifications,
  customerPayments,
  authService,
  requireAuth
} = {}) {
  if (!express || typeof express.Router !== 'function') throw new TypeError('Express is required');
  if (!orders || typeof orders.listCustomerOrders !== 'function' || typeof orders.getCustomerOrder !== 'function' || typeof orders.cancelCustomerOrder !== 'function' || typeof orders.respondToFinalPrice !== 'function') {
    throw new TypeError('A PostgreSQL orders repository is required');
  }
  if (!notifications || typeof notifications.listNotifications !== 'function' || typeof notifications.markAllRead !== 'function') {
    throw new TypeError('A PostgreSQL notifications repository is required');
  }
  if (!customerPayments || typeof customerPayments.listPayments !== 'function' || typeof customerPayments.getBalance !== 'function') {
    throw new TypeError('A PostgreSQL customer payments repository is required');
  }
  if (!authService || typeof authService.updateProfile !== 'function') throw new TypeError('A PostgreSQL auth service is required');
  if (typeof requireAuth !== 'function') throw new TypeError('Authentication middleware is required');

  const router = express.Router();
  const asyncRoute = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

  router.get('/account', requireAuth, asyncRoute(async (req, res) => {
    const user = req.user;
    const [ordersList, notificationsList, paymentsList, balance] = await Promise.all([
      orders.listCustomerOrders(user.id, 100),
      notifications.listNotifications(user.id, { limit: 50 }),
      customerPayments.listPayments(user.id, { limit: 50 }),
      customerPayments.getBalance(user.id)
    ]);
    const freshUser = { ...user, balance: balance ? Number(balance.balance) : Number(user.balance || 0) };
    return res.render('account', {
      title: 'حسابي | AZA MARKET',
      user: freshUser,
      orders: ordersList,
      notifications: notificationsList,
      payments: paymentsList
    });
  }));

  router.get('/account/orders/:id', requireAuth, asyncRoute(async (req, res) => {
    const result = await orders.getCustomerOrder(req.params.id, req.user.id);
    if (!result) return res.status(404).render('error', {
      title: 'الطلب غير موجود', message: 'لم يتم العثور على الطلب أو لا تملك صلاحية عرضه.'
    });
    return res.render('order', {
      title: 'تفاصيل الطلب ' + result.order.order_number,
      order: result.order,
      items: result.items,
      events: result.events,
      qr: null
    });
  }));

  router.post('/account/profile', requireAuth, asyncRoute(async (req, res) => {
    const profile = {
      name: req.body?.name,
      phone: req.body?.phone,
      address: req.body?.address,
      actorUserId: req.user.id
    };
    await authService.updateProfile(req.user.id, profile);
    return res.redirect('/account?updated=1');
  }));

  router.post('/account/orders/:id/final-price', requireAuth, asyncRoute(async (req, res) => {
    const decision = String(req.body?.decision || '');
    if (!['approve', 'reject'].includes(decision)) {
      return res.status(400).redirect('/account/orders/' + encodeURIComponent(req.params.id) + '?error=invalid_decision');
    }
    const result = await orders.respondToFinalPrice(req.params.id, req.user.id, decision === 'approve');
    return res.redirect('/account/orders/' + encodeURIComponent(req.params.id) + (result.approved ? '?approved=1' : '?cancelled=1'));
  }));


  router.post('/account/orders/:id/cancel', requireAuth, asyncRoute(async (req, res) => {
    await orders.cancelCustomerOrder(req.params.id, req.user.id);
    return res.redirect('/account/orders/' + encodeURIComponent(req.params.id) + '?cancelled=1');
  }));


  router.post('/account/notifications/read', requireAuth, asyncRoute(async (req, res) => {
    await notifications.markAllRead(req.user.id);
    return res.redirect('/account#notifications');
  }));

  return router;
}

module.exports = { createPostgresAccountRouter };
