'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const Database = require('better-sqlite3');

const ROOT = __dirname;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aza-recovery-'));
const PORT = 3197;
const BASE = `http://127.0.0.1:${PORT}`;
const outbox = path.join(tmp, 'outbox.jsonl');
const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development',
  DATA_DIR: tmp, DB_PATH: path.join(tmp, 'test.db'), MAIL_OUTBOX_FILE: outbox,
  ORDER_RATE_LIMIT_MAX: '2', ADMIN_NAME: 'Admin', ADMIN_EMAIL: 'admin@test.ma',
  ADMIN_PHONE: '0612345678', ADMIN_PASSWORD: 'admin-password-123' };

class Client {
  constructor() { this.cookie = ''; this.csrf = ''; }
  async request(p, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (this.cookie) headers.Cookie = this.cookie;
    if (this.csrf) headers['X-CSRF-Token'] = this.csrf;
    if (options.form) { headers['Content-Type'] = 'application/x-www-form-urlencoded';
      options.body = new URLSearchParams({ _csrf: this.csrf, ...options.form }); }
    const r = await fetch(BASE + p, { ...options, headers, redirect: 'manual' });
    for (const raw of r.headers.getSetCookie()) {
      const pair = raw.split(';')[0];
      if (pair.startsWith('aza_session=')) this.cookie = pair;
    }
    const text = await r.text();
    const m = text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    let json = null; try { json = JSON.parse(text); } catch (_) {}
    return { status: r.status, headers: r.headers, text, json, location: r.headers.get('location') };
  }
  get(p) { return this.request(p, { method: 'GET' }); }
  post(p, form) { return this.request(p, { method: 'POST', form }); }
  json(p, data) { return this.request(p, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }); }
}
const mails = () => fs.existsSync(outbox)
  ? fs.readFileSync(outbox, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const linkFor = (subjectPart) => {
  const mail = [...mails()].reverse().find(m => m.subject.includes(subjectPart));
  assert.ok(mail, `mail not found: ${subjectPart}`);
  return mail.text.match(/https?:\/\/\S+/)[0].replace(BASE, '');
};

(async () => {
  spawnSync('node', ['seed.js'], { cwd: ROOT, env, stdio: 'inherit' });
  spawnSync('node', ['create-admin.js'], { cwd: ROOT, env, stdio: 'inherit' });
  const seedDb = new Database(env.DB_PATH);
  seedDb.prepare(`INSERT INTO products (sku,name_ar,selling_price,purchase_price,stock,unit,active)
    VALUES ('T1','منتج تجريبي',10,5,100,'piece',1)`).run();
  seedDb.close();
  const server = spawn('node', ['server.js'], { cwd: ROOT, env, stdio: 'inherit' });
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(BASE + '/health')).ok) break; } catch (_) {}
      await new Promise(r => setTimeout(r, 200));
    }
    const c = new Client();
    await c.get('/register');
    let r = await c.post('/register', { name: 'زبون تجريبي', email: 'cust@test.ma',
      phone: '0612345679', password: 'customer-password-1', address: '' });
    assert.equal(r.status, 302, r.text);
    r = await c.json('/api/orders', { fulfillment: 'pickup', items: [{ product_id: 1, quantity: 1 }] });
    assert.equal(r.status, 403, 'unverified customer must not order: ' + r.text);
    r = await c.get(linkFor('تأكيد البريد'));
    assert.equal(r.status, 302);
    await c.get('/account');
    r = await c.json('/api/orders', { fulfillment: 'pickup', items: [{ product_id: 1, quantity: 1 }] });
    assert.equal(r.status, 201, r.text);
    r = await c.json('/api/orders', { fulfillment: 'pickup', items: [{ product_id: 1, quantity: 1 }] });
    assert.equal(r.status, 201, r.text);
    r = await c.json('/api/orders', { fulfillment: 'pickup', items: [{ product_id: 1, quantity: 1 }] });
    assert.equal(r.status, 429, 'order rate limit: ' + r.text);
    assert.ok(Number(r.headers.get('retry-after')) > 0, 'Retry-After header');

    const anon = new Client();
    await anon.get('/forgot-password');
    r = await anon.post('/forgot-password', { email: 'nobody@test.ma' });
    assert.equal(r.status, 200); assert.ok(r.text.includes('إلا كان هاد البريد مسجلاً'));
    r = await anon.post('/forgot-password', { email: 'cust@test.ma' });
    assert.equal(r.status, 200);
    const resetLink = linkFor('إعادة تعيين');
    const token = new URL(BASE + resetLink).searchParams.get('token');
    await anon.get(resetLink);
    r = await anon.post('/reset-password', { token, password: 'new-customer-password-2' });
    assert.equal(r.status, 200, r.text); assert.ok(r.text.includes('تبدلات كلمة المرور'));
    r = await c.get('/account');
    assert.equal(r.status, 302, 'old session revoked');
    await anon.get('/reset-password?token=' + token);
    r = await anon.post('/reset-password', { token, password: 'another-password-333' });
    assert.equal(r.status, 400, 'reset token single-use');
    const c2 = new Client();
    await c2.get('/login');
    r = await c2.post('/login', { email: 'cust@test.ma', password: 'new-customer-password-2', next: '/account' });
    assert.equal(r.status, 302, 'login with new password');

    const admin = new Client();
    await admin.get('/login');
    r = await admin.post('/login', { email: 'admin@test.ma', password: 'admin-password-123', next: '/admin' });
    assert.equal(r.status, 302, r.text);
    await admin.get('/admin/settings');
    r = await admin.post('/admin/settings', { store_name: 'AZA MARKET', city: 'أكادير',
      address: 'أكادير، حي السلام', phone: '0661234567', email: 'shop@test.ma',
      opening_hours: 'يومياً من 09:00 إلى 21:00' });
    assert.equal(r.status, 302, r.text);
    r = await new Client().get('/');
    assert.ok(r.text.includes('أكادير، حي السلام') && r.text.includes('0661234567') &&
      r.text.includes('shop@test.ma') && r.text.includes('09:00'), 'footer uses store settings');
    console.log('PASS account recovery, verification, order rate limit, store settings');
  } finally { server.kill('SIGTERM'); }
})().catch(e => { console.error(e); process.exit(1); });
