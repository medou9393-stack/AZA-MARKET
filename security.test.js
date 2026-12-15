'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { timingSafeStringEqual, safeRedirectPath, csvCell, resolveQrSecret, createRateLimiter } = require('./security');

assert.equal(timingSafeStringEqual('abc', 'abc'), true);
assert.equal(timingSafeStringEqual('abc', 'abd'), false);
assert.equal(timingSafeStringEqual('', ''), false);
assert.equal(safeRedirectPath('/admin/orders'), '/admin/orders');
for (const bad of ['//evil.example', '/\\evil.example', 'https://evil.example', '/x\\y', '']) {
  assert.equal(safeRedirectPath(bad), '/account', bad);
}
assert.equal(csvCell('=2+2'), '"\'=2+2"');
assert.equal(csvCell('@SUM(A1)'), '"\'@SUM(A1)"');
assert.equal(csvCell('normal "x"'), '"normal ""x"""');
assert.throws(() => resolveQrSecret({ NODE_ENV: 'production', QR_SECRET: 'short' }), /at least 32/);
assert.throws(() => resolveQrSecret({ NODE_ENV: 'production', QR_SECRET: 'aza-market-development-only-change-this-secret' }), /at least 32/);
assert.equal(resolveQrSecret({ NODE_ENV: 'production', QR_SECRET: 'x'.repeat(40) }).developmentSecret, false);
assert.equal(resolveQrSecret({ NODE_ENV: 'development' }).developmentSecret, true);
assert.notEqual(resolveQrSecret({}).secret, resolveQrSecret({}).secret);

// Rate limiter returns 429 + Retry-After after the limit.
const limiter = createRateLimiter({ windowMs: 60000, max: 2 });
let status; let headers = {};
const res = { setHeader(k, v) { headers[k] = v; }, status(c) { status = c; return this; }, render() { return this; } };
const req = { ip: '127.0.0.1', body: { email: 'a@example.com' } };
let passed = 0;
limiter(req, res, () => passed++); limiter(req, res, () => passed++); limiter(req, res, () => passed++);
assert.equal(passed, 2); assert.equal(status, 429); assert.ok(Number(headers['Retry-After']) > 0);

// No published demo credentials or inline scripts/handlers in templates.
const root = __dirname;
for (const file of fs.readdirSync(root).filter(f => f.endsWith('.ejs'))) {
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  assert.doesNotMatch(text, /Customer@12345|حساب تجريبي:/, file);
  assert.doesNotMatch(text, /\son(?:click|submit|change)=/, file);
  assert.doesNotMatch(text, /<script(?![^>]*\bsrc=)(?![^>]*type=\"application\/json\")[^>]*>/, file);
}
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
assert.doesNotMatch(server, /scriptSrc: \["'self'", "'unsafe-inline'"\]/);
assert.doesNotMatch(server, /req\.query\?\._csrf/);
console.log('PASS security helpers, rate limiting, CSP template hygiene');
