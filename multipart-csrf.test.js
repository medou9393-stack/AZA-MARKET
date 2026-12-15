'use strict';

const assert = require('node:assert/strict');
const { createMultipartCsrfOriginGuard, isSameOrigin } = require('./multipart-csrf');

function runGuard(headers, hostname = 'shop.example.com') {
  let nextCalled = false;
  let statusCode = null;
  let body = null;
  const req = {
    headers,
    hostname,
    get(name) { return headers[String(name).toLowerCase()]; }
  };
  const res = {
    status(code) { statusCode = code; return this; },
    send(value) { body = value; return this; }
  };
  createMultipartCsrfOriginGuard()(req, res, () => { nextCalled = true; });
  return { nextCalled, statusCode, body };
}

assert.equal(isSameOrigin({
  headers: { origin: 'https://shop.example.com', host: 'shop.example.com' },
  hostname: 'shop.example.com',
  get(name) { return this.headers[name]; }
}, { requireOrigin: true }), true);

const sameOrigin = runGuard({
  'content-type': 'multipart/form-data; boundary=----test',
  origin: 'https://shop.example.com',
  host: 'shop.example.com',
  'sec-fetch-site': 'same-origin'
});
assert.equal(sameOrigin.nextCalled, true, 'same-origin multipart requests reach the upload parser');

const missingOrigin = runGuard({
  'content-type': 'multipart/form-data; boundary=----test',
  host: 'shop.example.com'
});
assert.equal(missingOrigin.nextCalled, false, 'multipart upload without Origin is rejected before parsing');
assert.equal(missingOrigin.statusCode, 403);

const crossOrigin = runGuard({
  'content-type': 'multipart/form-data; boundary=----test',
  origin: 'https://attacker.example',
  host: 'shop.example.com',
  'sec-fetch-site': 'cross-site'
});
assert.equal(crossOrigin.nextCalled, false, 'cross-site multipart upload is rejected before parsing');
assert.equal(crossOrigin.statusCode, 403);

const forgedFetchMetadata = runGuard({
  'content-type': 'multipart/form-data; boundary=----test',
  origin: 'https://shop.example.com',
  host: 'shop.example.com',
  'sec-fetch-site': 'cross-site'
});
assert.equal(forgedFetchMetadata.nextCalled, false, 'cross-site Fetch Metadata is rejected even with a matching Origin header');
assert.equal(forgedFetchMetadata.statusCode, 403);

const notMultipart = runGuard({
  'content-type': 'application/json',
  host: 'shop.example.com'
});
assert.equal(notMultipart.nextCalled, true, 'non-multipart requests are left to the normal CSRF guard');

console.log('PASS multipart CSRF origin guard (same-origin accepted; missing/cross-origin requests rejected before multer)');
