'use strict';

const { createAuditRepository } = require('./audit.repository');
const { normalizeCouponInput, publicOffers } = require('./coupons');

/** Coupon administration for the isolated aza_app PostgreSQL schema. */
function createCouponsRepository(database) {
  if (!database || typeof database.transaction !== 'function' ||
      typeof database.one !== 'function' || typeof database.many !== 'function') {
    throw new TypeError('A transactional PostgreSQL database adapter is required');
  }
  const audit = createAuditRepository(database);
  const columns = 'id,code,description,discount_type,discount_value,min_subtotal,max_discount,starts_at,ends_at,usage_limit,per_customer_limit,used_count,active,created_at,updated_at';

  function validId(value) {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0) throw Object.assign(new Error('معرّف الكوبون غير صحيح'), { status: 400 });
    return id;
  }
  function duplicate(error) {
    if (error && (error.code === '23505' || /unique|duplicate/i.test(String(error.message || '')))) {
      throw Object.assign(new Error('رمز الكوبون مستعمل من قبل'), { status: 409 });
    }
    throw error;
  }

  async function listCoupons({ includeInactive = true, limit = 200 } = {}) {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 200)));
    return database.many(
      `SELECT ${columns} FROM aza_app.coupons WHERE ($1::boolean OR active=TRUE) ORDER BY active DESC,id DESC LIMIT $2`,
      [includeInactive !== false, safeLimit]
    );
  }

  async function listActiveOffers({ limit = 6 } = {}) {
    const rows = await database.many(
      `SELECT ${columns} FROM aza_app.coupons
       WHERE active=TRUE
         AND (starts_at IS NULL OR starts_at <= NOW())
         AND (ends_at IS NULL OR ends_at >= NOW())
         AND (usage_limit IS NULL OR used_count < usage_limit)
       ORDER BY ends_at ASC NULLS LAST, id DESC LIMIT $1`,
      [Math.max(1, Math.min(24, Math.trunc(Number(limit) || 6)))]
    );
    return publicOffers(rows, { limit });
  }

  async function createCoupon(input = {}) {
    const f = normalizeCouponInput(input);
    try {
      return await database.transaction(async tx => {
        const coupon = await tx.one(
          `INSERT INTO aza_app.coupons
           (code,description,discount_type,discount_value,min_subtotal,max_discount,starts_at,ends_at,usage_limit,per_customer_limit,active,created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${columns}`,
          [f.code, f.description, f.discount_type, f.discount_value, f.min_subtotal, f.max_discount,
            f.starts_at, f.ends_at, f.usage_limit, f.per_customer_limit, f.active,
            input.actorUserId ?? input.actor_user_id ?? null]
        );
        await audit.recordInTransaction(tx, {
          actorUserId: input.actorUserId ?? input.actor_user_id ?? null,
          action: 'coupon.created', entityType: 'coupon', entityId: coupon.id,
          details: { code: f.code, discount_type: f.discount_type, discount_value: f.discount_value }
        });
        return coupon;
      });
    } catch (error) { duplicate(error); }
  }

  async function updateCoupon(couponId, input = {}) {
    const id = validId(couponId);
    const f = normalizeCouponInput(input);
    try {
      return await database.transaction(async tx => {
        const coupon = await tx.one(
          `UPDATE aza_app.coupons SET code=$2,description=$3,discount_type=$4,discount_value=$5,min_subtotal=$6,
           max_discount=$7,starts_at=$8,ends_at=$9,usage_limit=$10,per_customer_limit=$11,active=$12,updated_at=NOW()
           WHERE id=$1 RETURNING ${columns}`,
          [id, f.code, f.description, f.discount_type, f.discount_value, f.min_subtotal, f.max_discount,
            f.starts_at, f.ends_at, f.usage_limit, f.per_customer_limit, f.active]
        );
        if (!coupon) throw Object.assign(new Error('الكوبون غير موجود'), { status: 404 });
        await audit.recordInTransaction(tx, {
          actorUserId: input.actorUserId ?? input.actor_user_id ?? null,
          action: 'coupon.updated', entityType: 'coupon', entityId: id,
          details: { code: f.code, active: f.active }
        });
        return coupon;
      });
    } catch (error) { duplicate(error); }
  }

  async function setCouponActive(couponId, active, input = {}) {
    const id = validId(couponId);
    return database.transaction(async tx => {
      const coupon = await tx.one(
        `UPDATE aza_app.coupons SET active=$2,updated_at=NOW() WHERE id=$1 RETURNING ${columns}`,
        [id, active === true]
      );
      if (!coupon) throw Object.assign(new Error('الكوبون غير موجود'), { status: 404 });
      await audit.recordInTransaction(tx, {
        actorUserId: input.actorUserId ?? input.actor_user_id ?? null,
        action: active ? 'coupon.enabled' : 'coupon.disabled', entityType: 'coupon', entityId: id,
        details: { code: coupon.code }
      });
      return coupon;
    });
  }

  return Object.freeze({ listCoupons, listActiveOffers, createCoupon, updateCoupon, setCouponActive });
}

module.exports = { createCouponsRepository };
