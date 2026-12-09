'use strict';

function isSameOrigin(req, { requireOrigin = false } = {}) {
  const originHeader = typeof req.get === 'function' ? req.get('origin') : req.headers?.origin;
  if (!originHeader || originHeader === 'null') return !requireOrigin;
  try {
    const origin = new URL(originHeader);
    const forwardedHost = (typeof req.get === 'function' && (req.get('x-forwarded-host') || req.get('host')))
      || req.headers?.['x-forwarded-host'] || req.headers?.host;
    // Compare the complete authority (hostname + port) against the host
    // accepted by Express/proxy. req.hostname may be rewritten independently
    // by trust-proxy settings, so requiring a second hostname comparison can
    // reject a legitimate browser Origin behind a proxy.
    const acceptedHost = String(forwardedHost || '').split(',')[0].trim().toLowerCase();
    return Boolean(acceptedHost && origin.host.toLowerCase() === acceptedHost);
  } catch (_) {
    return false;
  }
}

function createMultipartCsrfOriginGuard() {
  return function multipartCsrfOriginGuard(req, res, next) {
    const contentType = String(typeof req.get === 'function' ? req.get('content-type') : req.headers?.['content-type'] || '');
    if (!contentType.toLowerCase().startsWith('multipart/form-data')) return next();

    const site = typeof req.get === 'function' ? req.get('sec-fetch-site') : req.headers?.['sec-fetch-site'];
    if (site && String(site).toLowerCase() === 'cross-site') {
      return res.status(403).send('مصدر الطلب غير مسموح');
    }
    if (!isSameOrigin(req, { requireOrigin: true })) {
      return res.status(403).send('مصدر طلب رفع الملف غير مسموح');
    }
    return next();
  };
}

module.exports = { isSameOrigin, createMultipartCsrfOriginGuard };
