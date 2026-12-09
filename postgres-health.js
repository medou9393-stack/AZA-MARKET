'use strict';

const REQUIRED_TABLES = Object.freeze([
  'users', 'sessions', 'categories', 'products', 'orders', 'order_items',
  'order_events', 'notifications', 'stock_movements', 'suppliers', 'purchases',
  'purchase_items', 'supplier_payments', 'sales', 'sale_items', 'sale_returns',
  'customer_payments', 'expenses', 'audit_log'
]);

function createPostgresHealthService(database) {
  if (!database || typeof database.one !== 'function' || typeof database.many !== 'function') {
    throw new TypeError('A PostgreSQL database adapter is required');
  }

  async function liveness() {
    return { live: true };
  }

  async function readiness() {
    try {
      await database.one('SELECT 1 AS ok');
      const rows = await database.many(
        "SELECT table_name FROM information_schema.tables WHERE table_schema='aza_app' AND table_type='BASE TABLE'",
        []
      );
      const existing = new Set(rows.map(row => String(row.table_name)));
      const missingTables = REQUIRED_TABLES.filter(name => !existing.has(name));
      return {
        ready: missingTables.length === 0,
        schema: 'aza_app',
        missingTables
      };
    } catch (_) {
      return { ready: false, schema: 'aza_app', missingTables: REQUIRED_TABLES.slice(), reason: 'database_unavailable' };
    }
  }

  return Object.freeze({ liveness, readiness });
}

module.exports = { createPostgresHealthService, REQUIRED_TABLES };
