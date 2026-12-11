'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const server = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
const view = fs.readFileSync(path.join(__dirname, 'staff-management.ejs'), 'utf8');
const nav = fs.readFileSync(path.join(__dirname, 'admin-header.ejs'), 'utf8');

assert.match(server, /app\.get\('\/admin\/staff', requireAdmin/);
assert.match(server, /app\.post\('\/admin\/staff', requireAdmin/);
assert.match(server, /app\.post\('\/admin\/staff\/:id', requireAdmin/);
assert.match(server, /app\.post\('\/admin\/staff\/:id\/deactivate', requireAdmin/);
assert.match(server, /hashPassword\(password\)/);
assert.ok(server.includes(String.raw`/^[^\s@]+@[^\s@]+\.[^\s@]+$/`), 'staff email validation must reject whitespace');
assert.match(server, /DELETE FROM sessions WHERE user_id=\?/);
assert.match(server, /id === req\.user\.id/);
assert.match(server, /if \(req\.body\.active !== '1'\)[\s\S]*?DELETE FROM sessions WHERE user_id=\?/);
assert.match(server, /current\.role !== 'staff'/);
assert.match(server, /normalizePermissions\(req\.body\.permissions/);
assert.match(view, /name="_csrf"/);
assert.match(view, /name="permissions"/);
assert.match(view, /name="active"/);
assert.match(view, /autocomplete="new-password"/);
assert.match(nav, /href="\/admin\/staff"/);
assert.match(server, /res\.locals\.canPermission = permission => hasPermission/);
assert.match(nav, /canPermission\('orders'\)/);
assert.match(nav, /canPermission\('products\.manage'\)/);
console.log('Staff management route and UI security tests passed');
