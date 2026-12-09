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
  REPORTS_VIEW: 'reports.view'
});
const ALL_PERMISSIONS = Object.freeze(Object.values(PERMISSIONS));
const DEFAULT_STAFF_PERMISSIONS = Object.freeze([PERMISSIONS.POS, PERMISSIONS.CASH, PERMISSIONS.SALES].filter(Boolean));
function normalizePermissions(value, { allowEmpty = true } = {}) {
  if (value == null || value === '') return [...DEFAULT_STAFF_PERMISSIONS];
  const input = Array.isArray(value) ? value : String(value).split(',');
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
