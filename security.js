'use strict';
const crypto = require('crypto');

function timingSafeStringEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (!left.length || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function safeRedirectPath(value, fallback = '/account') {
  const target = String(value || '');
  if (!target.startsWith('/') || target.startsWith('//') || target.startsWith('/\\') || /[\u0000-\u001f\u007f\\]/.test(target)) return fallback;
  return target;
}

function csvCell(value) {
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

const WEAK_SECRETS = new Set([
  'aza-market-development-only-change-this-secret',
  'replace-with-a-long-random-secret',
  'change-this-secret', 'secret', 'qr-secret'
]);
function resolveQrSecret(env = process.env) {
  const configured = String(env.QR_SECRET || '').trim();
  const production = env.NODE_ENV === 'production';
  if (production && (configured.length < 32 || WEAK_SECRETS.has(configured) || configured.startsWith('replace-with-'))) {
    throw new Error('QR_SECRET must be a unique random value of at least 32 characters in production.');
  }
  if (!configured || WEAK_SECRETS.has(configured)) {
    return { secret: crypto.randomBytes(32).toString('hex'), developmentSecret: true };
  }
  return { secret: configured, developmentSecret: false };
}

function createRateLimiter({ windowMs = 15 * 60000, max = 15, maxKeys = 10000, keyFn = null, json = false } = {}) {
  const attempts = new Map();
  return function rateLimit(req, res, next) {
    const now = Date.now();
    const identity = String(req.body?.email || '').trim().toLowerCase().slice(0, 120);
    const key = keyFn ? String(keyFn(req)) : `${req.ip || 'unknown'}|${identity}`;
    let record = attempts.get(key);
    if (!record || record.reset <= now) {
      if (attempts.size >= maxKeys) {
        for (const [k, v] of attempts) if (v.reset <= now) attempts.delete(k);
        if (attempts.size >= maxKeys) attempts.delete(attempts.keys().next().value);
      }
      record = { count: 0, reset: now + windowMs };
      attempts.set(key, record);
    }
    record.count += 1;
    if (record.count > max) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((record.reset - now) / 1000))));
      if (json) return res.status(429).json({ error: 'طلبات كثيرة. يرجى الانتظار قبل المحاولة مجدداً.' });
      return res.status(429).render('error', { title: 'محاولات كثيرة', message: 'يرجى الانتظار قبل المحاولة مجدداً.' });
    }
    return next();
  };
}

module.exports = { timingSafeStringEqual, safeRedirectPath, csvCell, resolveQrSecret, createRateLimiter };
