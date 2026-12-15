'use strict';

const PERMISSIONS = Object.freeze({
  CASH: 'cash',
  POS: 'pos',
  ORDERS: 'orders',
  SCANNER: 'scanner',
  INVENTORY_READ: 'inventory.read',
  INVENTORY_ADJUST: 'inventory.adjust',
  PRODUCTS_MANAGE: 'products.manage',
  CATEGORIES_MANAGE: 'categories.manage',
  SUPPLIERS_MANAGE: 'suppliers.manage',
  PURCHASES_MANAGE: 'purchases.manage',
  CUSTOMERS_MANAGE: 'customers.manage',
  EXPENSES_MANAGE: 'expenses.manage',
  REPORTS_VIEW: 'reports.view',
  COUPONS_MANAGE: 'coupons.manage'
});
const ALL_PERMISSIONS = Object.freeze(Object.values(PERMISSIONS));
const DEFAULT_STAFF_PERMISSIONS = Object.freeze([PERMISSIONS.POS, PERMISSIONS.CASH]);
function normalizePermissions(value, { allowEmpty = true } = {}) {
  if (value == null) return [...DEFAULT_STAFF_PERMISSIONS];
  if (value === '') return [];
  let input = value;
  if (typeof input === 'string') {
    const raw = input.trim();
    if (raw.startsWith('[')) {
      try { input = JSON.parse(raw); } catch (_) { throw new TypeError('Unsupported staff permission'); }
    } else input = raw.split(',');
  }
  if (!Array.isArray(input)) throw new TypeError('Unsupported staff permission');
  const clean = [...new Set(input.map(item => String(item).trim()).filter(Boolean))];
  if ((!allowEmpty && clean.length === 0) || clean.some(item => !ALL_PERMISSIONS.includes(item))) {
    throw new TypeError('Unsupported staff permission');
  }
  return clean;
}
function hasPermission(user, permission) {
  return user?.role === 'admin' || (user?.role === 'staff' && Array.isArray(user.permissions) && user.permissions.includes(permission));
}
function createPermissionGuard(permission) {
  if (!ALL_PERMISSIONS.includes(permission)) throw new TypeError('Unknown permission');
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ ok: false, error: 'Authentication required' });
    if (req.user.role === 'admin' || (req.user.role === 'staff' && Array.isArray(req.user.permissions) && req.user.permissions.includes(permission))) return next();
    return res.status(403).json({ ok: false, error: 'Permission denied' });
  };
}
module.exports = { PERMISSIONS, ALL_PERMISSIONS, DEFAULT_STAFF_PERMISSIONS, normalizePermissions, hasPermission, createPermissionGuard };
