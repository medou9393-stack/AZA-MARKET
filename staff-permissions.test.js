'use strict';

const assert = require('node:assert/strict');
const {
  PERMISSIONS, ALL_PERMISSIONS, DEFAULT_STAFF_PERMISSIONS,
  normalizePermissions, hasPermission, createPermissionGuard
} = require('./staff-permissions');

assert.deepEqual(normalizePermissions(null), DEFAULT_STAFF_PERMISSIONS);
assert.deepEqual(normalizePermissions(JSON.stringify([PERMISSIONS.POS, PERMISSIONS.ORDERS])), [PERMISSIONS.POS, PERMISSIONS.ORDERS]);
assert.deepEqual(normalizePermissions('pos, cash, pos'), ['pos', 'cash']);
assert.deepEqual(normalizePermissions(''), []);
assert.throws(() => normalizePermissions('unknown.permission'), /Unsupported/);
assert.throws(() => normalizePermissions('["pos","root"]'), /Unsupported/);
assert.equal(hasPermission({ role: 'admin', permissions: [] }, PERMISSIONS.REPORTS_VIEW), true);
assert.equal(hasPermission({ role: 'staff', permissions: [PERMISSIONS.POS] }, PERMISSIONS.POS), true);
assert.equal(hasPermission({ role: 'staff', permissions: [PERMISSIONS.POS] }, PERMISSIONS.ORDERS), false);
assert.equal(hasPermission({ role: 'customer', permissions: ALL_PERMISSIONS }, PERMISSIONS.POS), false);

let nextCalled = false;
const guard = createPermissionGuard(PERMISSIONS.ORDERS);
guard({ user: { role: 'staff', permissions: [PERMISSIONS.ORDERS] } }, { status() { return this; }, json() { throw new Error('unexpected denial'); } }, () => { nextCalled = true; });
assert.equal(nextCalled, true);
let deniedStatus = 0;
guard({ user: { role: 'staff', permissions: [] } }, { status(code) { deniedStatus = code; return this; }, json(body) { assert.equal(body.error, 'Permission denied'); } }, () => { throw new Error('unexpected access'); });
assert.equal(deniedStatus, 403);
console.log('Staff permissions tests passed');
