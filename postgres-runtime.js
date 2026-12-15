'use strict';

const { createPostgresDatabase } = require('./postgres');
const { createPostgresHealthService } = require('./postgres-health');
const { createCatalogRepository } = require('./catalog.repository');
const { createCatalogAdminRepository } = require('./catalog-admin.repository');
const { createInventoryRepository } = require('./inventory.repository');
const { createOrdersRepository } = require('./orders.repository');
const { createUsersRepository } = require('./users.repository');
const { createNotificationsRepository } = require('./notifications.repository');
const { createSuppliersRepository } = require('./suppliers.repository');
const { createPurchasesRepository } = require('./purchases.repository');
const { createSalesRepository } = require('./sales.repository');
const { createCustomerPaymentsRepository } = require('./customer-payments.repository');
const { createExpensesRepository } = require('./expenses.repository');
const { createReportsRepository } = require('./reports.repository');
const { createCashRegisterRepository } = require('./cash-register.repository');
const { createAuditRepository } = require('./audit.repository');
const { createStoreSettingsRepository } = require('./store-settings.repository');
const { createCouponsRepository } = require('./coupons.repository');
const { createAuthService } = require('./auth-service');
const { createPostgresSessionMiddleware } = require('./postgres-auth-middleware');
const { createPostgresRequestContextMiddleware } = require('./postgres-request-context');
const { createPostgresAuthRouter } = require('./postgres-auth-routes');
const { createPostgresStorefrontRouter } = require('./postgres-storefront-routes');
const { createPostgresOrderPublicRouter } = require('./postgres-order-public-routes');
const { createPostgresAccountRouter } = require('./postgres-account-routes');
const { createPostgresOrderAdminRouter } = require('./postgres-order-admin-routes');
const { createPostgresOperationsRouter } = require('./postgres-operations-routes');
const { createPostgresAdminUiRouter } = require('./postgres-admin-ui');
const { createPermissionGuard } = require('./staff-permissions');

/**
 * Compose the complete isolated PostgreSQL app boundary.
 * The caller supplies a configured pg Pool and the same CSRF middleware used
 * by the host app. This factory does not connect, migrate, or mount anything
 * into the running Express application by itself.
 */
function createPostgresRuntime({
  pool, express, csrfMiddleware, isProduction = false, authRateLimit,
  commonLocals = {}, sessionDays = 30
} = {}) {
  if (!express || typeof express.Router !== 'function') throw new TypeError('Express is required');
  if (typeof csrfMiddleware !== 'function') throw new TypeError('A CSRF middleware is required');
  if (typeof pool?.connect !== 'function') throw new TypeError('A configured PostgreSQL pool is required');

  const database = createPostgresDatabase(pool);
  const repositories = {
    catalog: createCatalogRepository(database),
    catalogAdmin: createCatalogAdminRepository(database),
    inventory: createInventoryRepository(database),
    orders: createOrdersRepository(database),
    users: createUsersRepository(database),
    notifications: createNotificationsRepository(database),
    suppliers: createSuppliersRepository(database),
    purchases: createPurchasesRepository(database),
    sales: createSalesRepository(database),
    customerPayments: createCustomerPaymentsRepository(database),
    expenses: createExpensesRepository(database),
    reports: createReportsRepository(database),
    cashRegister: createCashRegisterRepository(database),
    audit: createAuditRepository(database),
    storeSettings: createStoreSettingsRepository(database),
    coupons: createCouponsRepository(database)
  };
  const authService = createAuthService({ users: repositories.users, sessionDays });
  const health = createPostgresHealthService(database);
  const requireAuth = (req, res, next) => {
    if (!req.user) return res.status(401).json({ ok: false, error: 'Authentication required' });
    next();
  };
  const requireStaff = (req, res, next) => {
    if (!req.user || !['staff', 'admin'].includes(req.user.role)) {
      return res.status(req.user ? 403 : 401).json({ ok: false, error: 'Staff access required' });
    }
    next();
  };
  const requirePermission = permission => createPermissionGuard(permission);
  const requireAdmin = (req, res, next) => {
    if (!req.user || req.user.role !== 'admin') {
      return res.status(req.user ? 403 : 401).json({ ok: false, error: 'Administrator access required' });
    }
    next();
  };

  const middleware = {
    session: createPostgresSessionMiddleware({ authService, isProduction, sessionDays }),
    requestContext: createPostgresRequestContextMiddleware({
      catalog: repositories.catalog, notifications: repositories.notifications, commonLocals
    }),
    csrf: csrfMiddleware
  };
  const routers = {
    auth: createPostgresAuthRouter({ express, authService, isProduction, authRateLimit }),
    storefront: createPostgresStorefrontRouter({ express, catalog: repositories.catalog, storeSettings: repositories.storeSettings, coupons: repositories.coupons }),
    publicOrders: createPostgresOrderPublicRouter({ express, orders: repositories.orders, requireAuth, authRateLimit }),
    account: createPostgresAccountRouter({
      express, orders: repositories.orders, notifications: repositories.notifications,
      customerPayments: repositories.customerPayments, requireAuth
    }),
    orderAdmin: createPostgresOrderAdminRouter({ express, orders: repositories.orders, requireStaff, requirePermission }),
    adminUi: createPostgresAdminUiRouter({ express, requireStaff }),
    operations: createPostgresOperationsRouter({
      express, catalog: repositories.catalogAdmin, inventory: repositories.inventory, authService,
      orders: repositories.orders, users: repositories.users, audit: repositories.audit, sales: repositories.sales, suppliers: repositories.suppliers, purchases: repositories.purchases,
      customerPayments: repositories.customerPayments, expenses: repositories.expenses, cashRegister: repositories.cashRegister,
      reports: repositories.reports, notifications: repositories.notifications, storeSettings: repositories.storeSettings, coupons: repositories.coupons, requireStaff, requireAdmin, requirePermission
    })
  };

  const healthRouter = express.Router();
  healthRouter.get('/health/live', async (_req, res) => res.status(200).json(await health.liveness()));
  healthRouter.get('/health/ready', async (_req, res) => {
    const state = await health.readiness();
    return res.status(state.ready ? 200 : 503).json(state);
  });

  const router = express.Router();
  router.use(healthRouter);
  router.use(middleware.session);
  router.use(middleware.requestContext);
  router.use(middleware.csrf);
  router.use(routers.auth);
  router.use(routers.storefront);
  router.use(routers.publicOrders);
  router.use(routers.account);
  router.use(routers.orderAdmin);
  router.use(routers.adminUi);
  router.use(routers.operations);

  return Object.freeze({
    database, repositories, authService, health, healthRouter, middleware, guards: { requireAuth, requireStaff, requireAdmin, requirePermission },
    routers, router
  });
}

module.exports = { createPostgresRuntime };
