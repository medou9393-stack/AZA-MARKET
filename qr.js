'use strict';

const crypto = require('crypto');
const QRCode = require('qrcode');

const { resolveQrSecret } = require('./security');
const { secret: SECRET, developmentSecret } = resolveQrSecret();

function sign(data) {
  return crypto.createHmac('sha256', SECRET).update(data).digest('base64url');
}

function makeOrderToken(orderId) {
  const payload = Buffer.from(JSON.stringify({
    v: 1,
    oid: Number(orderId),
    n: crypto.randomBytes(12).toString('base64url'),
    iat: Math.floor(Date.now() / 1000)
  }), 'utf8').toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function verifyOrderToken(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 2) return null;
    const [payload, signature] = parts;
    const expected = sign(payload);
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.v !== 1 || !Number.isInteger(data.oid) || data.oid < 1) return null;
    return { orderId: data.oid, nonce: data.n };
  } catch (_) {
    return null;
  }
}

async function qrDataUrl(token) {
  return QRCode.toDataURL(token, {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 420,
    color: { dark: '#080D0B', light: '#FFFFFF' }
  });
}

module.exports = { makeOrderToken, verifyOrderToken, qrDataUrl, developmentSecret };
