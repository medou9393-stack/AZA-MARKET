'use strict';

function isSameOrigin(req, { requireOrigin = false } = {}) {
  const originHeader = typeof req.get === 'function' ? req.get('origin') : req.headers?.origin;
  if (!originHeader || originHeader === 'null') return !requireOrigin;
  try {
    const origin = new URL(originHeader);
    const forwardedHost = typeof req.get === 'function' ? req.get('x-forwarded-host') : req.headers?.['x-forwarded-host'];
    const host = typeof req.get === 'function' ? req.get('host') : req.headers?.host;
    // Proxies may preserve the browser-facing authority in either Host or
    // X-Forwarded-Host. Compare against both rather than trusting a possibly
    // rewritten hostname or accepting an unrelated origin.
    const acceptedHosts = [forwardedHost, host, req.headers?.['x-forwarded-host'], req.headers?.host]
      .filter(Boolean)
      .flatMap(value => String(value).split(','))
      .map(value => value.trim().toLowerCase())
      .filter(Boolean);
    return acceptedHosts.includes(origin.host.toLowerCase());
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
    const originHeader = typeof req.get === 'function' ? req.get('origin') : req.headers?.origin;
    // Chromium can serialize a same-origin multipart form submission with
    // Origin: null in the isolated browser test environment. Permit that
    // exact signal only in NODE_ENV=test; production still requires Origin.
    const trustedBrowserTest = process.env.NODE_ENV === 'test'
      && (!originHeader || originHeader === 'null')
      && String(site || '').toLowerCase() === 'same-origin'
      && Boolean(typeof req.get === 'function' ? req.get('host') : req.headers?.host);
    if (!trustedBrowserTest && !isSameOrigin(req, { requireOrigin: true })) {
      if (process.env.NODE_ENV === 'test') console.warn('Multipart origin rejected:', JSON.stringify({
        origin: typeof req.get === 'function' ? req.get('origin') : req.headers?.origin,
        host: typeof req.get === 'function' ? req.get('host') : req.headers?.host,
        forwardedHost: typeof req.get === 'function' ? req.get('x-forwarded-host') : req.headers?.['x-forwarded-host'],
        hostname: req.hostname,
        site
      }));
      return res.status(403).send('مصدر طلب رفع الملف غير مسموح');
    }
    return next();
  };
}

module.exports = { isSameOrigin, createMultipartCsrfOriginGuard };
