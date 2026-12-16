'use strict';
// Minimal SMTP mailer (no extra dependency). Configure via env:
// SMTP_HOST, SMTP_PORT (587 STARTTLS / 465 implicit TLS), SMTP_USER,
// SMTP_PASS, SMTP_FROM, SMTP_SECURE=true|false.
// When SMTP is not configured mail is NOT sent and the token/link is never
// logged in production. For local tests only, MAIL_OUTBOX_FILE (ignored in
// production) appends messages as JSON lines so flows can be verified.
const fs = require('fs');
const net = require('net');
const tls = require('tls');

const isProduction = () => process.env.NODE_ENV === 'production';
function smtpConfig(env = process.env) {
  return {
    host: String(env.SMTP_HOST || '').trim(),
    port: Number(env.SMTP_PORT || 587),
    user: String(env.SMTP_USER || ''),
    pass: String(env.SMTP_PASS || ''),
    from: String(env.SMTP_FROM || env.SMTP_USER || 'AZA MARKET <no-reply@localhost>'),
    secure: env.SMTP_SECURE ? env.SMTP_SECURE === 'true' : Number(env.SMTP_PORT || 587) === 465
  };
}
function isMailerConfigured(env = process.env) {
  if (smtpConfig(env).host) return true;
  return !isProduction() && Boolean(env.MAIL_OUTBOX_FILE);
}

function encodeHeader(value) {
  return /[^\x20-\x7e]/.test(value) ? `=?UTF-8?B?${Buffer.from(value).toString('base64')}?=` : value;
}

function smtpSend(config, { to, subject, text }) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { socket.destroy(); reject(new Error('SMTP timeout')); }, 20000);
    let socket = config.secure
      ? tls.connect({ host: config.host, port: config.port, servername: config.host })
      : net.connect({ host: config.host, port: config.port });
    let buffer = '';
    const queue = [];
    let step = 0;
    const fromAddr = (config.from.match(/<([^>]+)>/) || [null, config.from])[1].trim();
    const message = [
      `From: ${encodeHeader(config.from)}`, `To: ${to}`,
      `Subject: ${encodeHeader(subject)}`, 'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '',
      Buffer.from(text).toString('base64').replace(/(.{76})/g, '$1\r\n'), '.'
    ].join('\r\n');
    const steps = [
      () => `EHLO ${require('os').hostname() || 'localhost'}`,
      ...(config.secure ? [] : [() => 'STARTTLS']),
      () => `EHLO ${require('os').hostname() || 'localhost'}`,
      ...(config.user ? [() => 'AUTH LOGIN', () => Buffer.from(config.user).toString('base64'),
        () => Buffer.from(config.pass).toString('base64')] : []),
      () => `MAIL FROM:<${fromAddr}>`,
      () => `RCPT TO:<${to}>`,
      () => 'DATA',
      () => message,
      () => 'QUIT'
    ];
    function fail(err) { clearTimeout(timeout); try { socket.destroy(); } catch (_) {} reject(err); }
    function onData(chunk) {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, idx); buffer = buffer.slice(idx + 2);
        if (/^\d{3}-/.test(line)) continue; // multiline continuation
        const code = Number(line.slice(0, 3));
        if (code >= 400) return fail(new Error(`SMTP error ${code}`));
        if (step >= steps.length) { clearTimeout(timeout); socket.end(); return resolve({ sent: true }); }
        const command = steps[step++]();
        if (command === 'STARTTLS') {
          socket.write(command + '\r\n');
          socket.once('data', () => {
            socket.removeAllListeners('data');
            const plain = socket;
            socket = tls.connect({ socket: plain, servername: config.host }, () => {
              socket.on('data', onData);
              socket.write(steps[step++]() + '\r\n');
            });
            socket.on('error', fail);
          });
          return;
        }
        socket.write(command + '\r\n');
      }
    }
    socket.on('data', onData);
    socket.on('error', fail);
  });
}

async function sendMail({ to, subject, text }, env = process.env) {
  const config = smtpConfig(env);
  if (!config.host) {
    if (!isProduction() && env.MAIL_OUTBOX_FILE) {
      fs.appendFileSync(env.MAIL_OUTBOX_FILE, JSON.stringify({ to, subject, text }) + '\n');
      return { sent: false, queued: 'outbox' };
    }
    // Never log the body: it contains single-use tokens.
    console.warn('SMTP not configured; email not sent to', String(to).replace(/^(.).*(@.*)$/, '$1***$2'));
    return { sent: false, queued: null };
  }
  return smtpSend(config, { to, subject, text });
}

module.exports = { sendMail, isMailerConfigured, smtpConfig };
