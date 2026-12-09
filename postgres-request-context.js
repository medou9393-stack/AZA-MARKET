'use strict';

/**
 * Async PostgreSQL replacement for the SQLite-backed shared EJS request locals.
 * Mount after PostgreSQL session middleware and before CSRF and route handlers.
 */
function createPostgresRequestContextMiddleware({ catalog, notifications, commonLocals = {} } = {}) {
  if (!catalog || typeof catalog.listCategories !== 'function') {
    throw new TypeError('A PostgreSQL catalog repository is required');
  }
  if (!notifications || typeof notifications.countUnread !== 'function') {
    throw new TypeError('A PostgreSQL notifications repository is required');
  }

  return async function postgresRequestContext(req, res, next) {
    try {
      if (!req.session || !Object.prototype.hasOwnProperty.call(req, 'user')) {
        throw new Error('PostgreSQL session middleware must run before request context');
      }
      const [categories, unreadNotifications] = await Promise.all([
        catalog.listCategories(),
        req.user ? notifications.countUnread(req.user.id) : Promise.resolve(0)
      ]);
      res.locals = res.locals || {};
      Object.assign(res.locals, commonLocals);
      res.locals.user = req.user || null;
      res.locals.csrfToken = req.session.csrf_token;
      res.locals.categories = categories;
      res.locals.unreadNotifications = unreadNotifications;
      res.locals.currentPath = req.path;
      res.locals.query = req.query || {};
      res.locals.appName = 'AZA MARKET';
      next();
    } catch (error) {
      next(error);
    }
  };
}

module.exports = { createPostgresRequestContextMiddleware };
