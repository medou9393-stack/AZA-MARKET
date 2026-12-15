'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aza-coupons-'));
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.UPLOAD_DIR = path.join(tmp, 'uploads');

const { normalizeCouponInput, couponDiscount, validateCouponForUse, isActiveOffer, publicOffers } = require('./coupons');
const { db } = require('./database');
const commerce = require('./commerce');

// --- Pure rules ---
assert.equal(couponDiscount({ discount_type: 'percent', discount_value: 10, min_subtotal: 0 }, 200), 20);
assert.equal(couponDiscount({ discount_type: 'percent', discount_value: 50, min_subtotal: 0, max_discount: 30 }, 200), 30, 'cap applies');
assert.equal(couponDiscount({ discount_type: 'fixed', discount_value: 500, min_subtotal: 0 }, 120), 120, 'fixed never exceeds subtotal');
assert.equal(couponDiscount({ discount_type: 'fixed', discount_value: 20, min_subtotal: 100 }, 80), 0, 'below minimum');
assert.throws(() => normalizeCouponInput({ code: 'x', discount_type: 'percent', discount_value: 10 }), /رمز الكوبون/);
assert.throws(() => normalizeCouponInput({ code: 'OK10', discount_type: 'percent', discount_value: 101 }), /100%/);
assert.throws(() => normalizeCouponInput({ code: 'OK10', discount_type: 'fixed', discount_value: 10, starts_at: '2027-01-02', ends_at: '2027-01-01' }), /تاريخ النهاية/);
const normalized = normalizeCouponInput({ code: ' welcome10 ', discount_type: 'percent', discount_value: '10', ends_at: '2027-01-31' });
assert.equal(normalized.code, 'WELCOME10');
assert.match(normalized.ends_at, /^2027-01-31T23:59:59/);
assert.throws(() => validateCouponForUse(null, { subtotal: 100 }), /غير موجود/);
assert.throws(() => validateCouponForUse({ active: 0, discount_type: 'fixed', discount_value: 5 }, { subtotal: 100 }), /موقوف/);
assert.throws(() => validateCouponForUse({ active: 1, discount_type: 'fixed', discount_value: 5, ends_at: '2020-01-01T00:00:00Z' }, { subtotal: 100 }), /انتهت صلاحية/);
assert.throws(() => validateCouponForUse({ active: 1, discount_type: 'fixed', discount_value: 5, starts_at: '2999-01-01T00:00:00Z' }, { subtotal: 100 }), /لم يبدأ/);
// Homepage offers: only enabled, in-window, non-exhausted coupons are public.
{
  const now = new Date('2026-12-15T12:00:00Z');
  const base = { discount_type: 'percent', discount_value: 10, min_subtotal: 100, max_discount: 50, active: 1, used_count: 0 };
  const rows = [
    { ...base, id: 1, code: 'LIVE10' },
    { ...base, id: 2, code: 'OFF10', active: 0 },
    { ...base, id: 3, code: 'OLD10', ends_at: '2026-12-01T00:00:00Z' },
    { ...base, id: 4, code: 'SOON10', starts_at: '2027-01-01T00:00:00Z' },
    { ...base, id: 5, code: 'GONE10', usage_limit: 3, used_count: 3 },
    { ...base, id: 6, code: 'LAST10', usage_limit: 3, used_count: 2, ends_at: '2026-12-20T00:00:00Z' }
  ];
  assert.equal(isActiveOffer(rows[0], now), true);
  assert.deepEqual(publicOffers(rows, { now }).map(o => o.code), ['LAST10', 'LIVE10'], 'active-only, soonest ending first');
  assert.equal(publicOffers(rows, { now })[0].used_count, undefined, 'no usage internals exposed');
}
console.log('PASS coupon rules');

// --- SQLite order flow ---
const userId = db.prepare("INSERT INTO users (name,email,phone,password_hash,role) VALUES ('زبون','c@example.test','0600000000','x','customer')").run().lastInsertRowid;
const user2Id = db.prepare("INSERT INTO users (name,email,phone,password_hash,role) VALUES ('زبون2','c2@example.test','0600000001','x','customer')").run().lastInsertRowid;
const productId = db.prepare("INSERT INTO products (sku,name_ar,purchase_price,selling_price,stock,unit) VALUES ('P1','منتج',60,100,50,'piece')").run().lastInsertRowid;
const user = { id: userId, name: 'زبون', phone: '0600000000', address: '' };
function addCoupon(fields) {
  const f = normalizeCouponInput(fields);
  return db.prepare(`INSERT INTO coupons (code,description,discount_type,discount_value,min_subtotal,max_discount,starts_at,ends_at,usage_limit,per_customer_limit,active)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(f.code, f.description, f.discount_type, f.discount_value, f.min_subtotal,
    f.max_discount, f.starts_at, f.ends_at, f.usage_limit, f.per_customer_limit, f.active ? 1 : 0).lastInsertRowid;
}
function order(code, qty = 2, who = user, extra = {}) {
  return commerce.createOrder({ user: who, fulfillment: 'pickup', items: [{ product_id: productId, quantity: qty }], couponCode: code, ...extra });
}

addCoupon({ code: 'PCT10', discount_type: 'percent', discount_value: 10, max_discount: 15 });
const pct = order('pct10', 2, user, { total: 1, discount: 999 }); // tampered totals ignored
assert.equal(pct.subtotal, 200); assert.equal(pct.discount, 15, 'percent capped'); assert.equal(pct.total, 185);
const pctRow = db.prepare('SELECT * FROM orders WHERE id=?').get(pct.id);
assert.equal(pctRow.coupon_code, 'PCT10'); assert.equal(pctRow.discount_amount, 15);
assert.equal(db.prepare("SELECT used_count FROM coupons WHERE code='PCT10'").get().used_count, 1);

addCoupon({ code: 'FIX30', discount_type: 'fixed', discount_value: 30, min_subtotal: 100 });
assert.throws(() => order('FIX30', 0.5), /الحد الأدنى/);
const fix = order('FIX30', 1);
assert.equal(fix.discount, 30); assert.equal(fix.total, 70);

addCoupon({ code: 'ONCE', discount_type: 'fixed', discount_value: 10, usage_limit: 1 });
order('ONCE', 1);
assert.throws(() => order('ONCE', 1, { ...user, id: user2Id }), /استُنفد/);

addCoupon({ code: 'PER1', discount_type: 'fixed', discount_value: 10, per_customer_limit: 1 });
const perFirst = order('PER1', 1);
assert.throws(() => order('PER1', 1), /الحد الأقصى/);
commerce.cancelOrder(perFirst.id, 'الإدارة', 'test');
assert.equal(db.prepare("SELECT used_count FROM coupons WHERE code='PER1'").get().used_count, 0, 'cancel releases usage');
order('PER1', 1); // usable again after release

addCoupon({ code: 'OFF', discount_type: 'fixed', discount_value: 10, active: false });
assert.throws(() => order('OFF', 1), /موقوف/);
assert.throws(() => order('NOPE', 1), /غير موجود/);
console.log('PASS coupon order flow, limits, tamper resistance, release on cancel');

// --- Picking recalculation + finalize sale snapshot ---
db.prepare("INSERT INTO cash_sessions (opening_cash,status) VALUES (0,'open')").run();
commerce.confirmOrder(pct.id, 'الإدارة');
const item = db.prepare('SELECT * FROM order_items WHERE order_id=?').get(pct.id);
commerce.updatePicking(pct.id, [{ id: item.id, actual: 1, missing_reason: 'نقص' }], 'الإدارة');
const picked = db.prepare('SELECT * FROM orders WHERE id=?').get(pct.id);
assert.equal(picked.products_subtotal, 100);
assert.equal(picked.discount_amount, 10, 'discount recomputed from snapshot terms');
assert.equal(picked.total, 90);
if (picked.customer_approval_status === 'pending') commerce.respondToFinalPrice(pct.id, userId, true);
commerce.markReady(pct.id, 'الإدارة');
const done = commerce.finalizeOrder(pct.id, 'الإدارة');
const sale = db.prepare('SELECT * FROM sales WHERE id=?').get(done.sale_id);
assert.equal(sale.discount, 10); assert.equal(sale.coupon_code, 'PCT10');
assert.equal(sale.total, 90); assert.equal(sale.paid, 90);
assert.equal(sale.gross_profit, 30, 'profit = subtotal - discount - cost');
console.log('PASS coupon picking recalculation and sale snapshot');

// --- PostgreSQL coupons repository (fake adapter) ---
(async () => {
  const { createCouponsRepository } = require('./coupons.repository');
  const calls = [];
  const fakeTx = {
    one: async (sql, params) => { calls.push([sql, params]); return { id: 7, code: params[0] || 'X', active: true }; },
    query: async (sql, params) => { calls.push([sql, params]); return { rows: [] }; },
    many: async () => []
  };
  const fakeDb = {
    transaction: async fn => fn(fakeTx),
    one: fakeTx.one,
    many: async (sql, params) => { calls.push([sql, params]); return [{ id: 7, code: 'PG10' }]; }
  };
  const repo = createCouponsRepository(fakeDb);
  const created = await repo.createCoupon({ code: 'pg10', discount_type: 'percent', discount_value: 10, actorUserId: 1 });
  assert.equal(created.code, 'PG10');
  assert.ok(calls.some(([sql]) => /INSERT INTO aza_app\.coupons/.test(sql)));
  assert.ok(calls.some(([sql]) => /audit_log/.test(sql)), 'coupon creation is audited');
  await repo.setCouponActive(7, false, { actorUserId: 1 });
  assert.ok(calls.some(([sql]) => /UPDATE aza_app\.coupons SET active/.test(sql)));
  const offers = await repo.listActiveOffers();
  assert.ok(Array.isArray(offers));
  assert.ok(calls.some(([sql]) => /used_count < usage_limit/.test(sql)), 'active offers query filters exhausted');
  const list = await repo.listCoupons();
  assert.equal(list[0].code, 'PG10');
  console.log('PASS PostgreSQL coupons repository');
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch(error => { console.error(error); process.exit(1); });
