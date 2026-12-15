'use strict';

// Shared coupon rules for the SQLite storefront and the PostgreSQL runtime.
// All money math is server-side; clients only ever submit a coupon code.

function round(value) { return Math.round((Number(value) + Number.EPSILON) * 100) / 100; }

function normalizeCouponCode(code) {
  return String(code || '').trim().toUpperCase().replace(/\s+/g, '');
}

function couponError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function optionalPositiveInt(value, label) {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw couponError(label + ' يجب أن يكون عدداً صحيحاً موجباً');
  return number;
}

function optionalMoney(value, label) {
  if (value == null || value === '') return null;
  const number = round(value);
  if (!Number.isFinite(number) || number < 0) throw couponError(label + ' غير صحيح');
  return number;
}

function optionalDate(value, label) {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  // Accept a plain date (admin form) or a full ISO timestamp (API).
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(text) ? text + 'T00:00:00.000Z' : text;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) throw couponError(label + ' غير صحيح');
  return date.toISOString();
}

// Validate + normalize admin coupon input (create/edit). Throws Arabic errors.
function normalizeCouponInput(input = {}) {
  const code = normalizeCouponCode(input.code);
  if (!/^[A-Z0-9][A-Z0-9_-]{1,39}$/.test(code)) {
    throw couponError('رمز الكوبون يجب أن يتكون من حروف لاتينية وأرقام (2 إلى 40 حرفاً)');
  }
  const discountType = String(input.discount_type ?? input.discountType ?? '').trim();
  if (!['percent', 'fixed'].includes(discountType)) throw couponError('نوع الخصم غير صحيح');
  const discountValue = round(input.discount_value ?? input.discountValue);
  if (!Number.isFinite(discountValue) || discountValue <= 0) throw couponError('قيمة الخصم يجب أن تكون أكبر من صفر');
  if (discountType === 'percent' && discountValue > 100) throw couponError('نسبة الخصم لا يمكن أن تتجاوز 100%');
  const minSubtotal = optionalMoney(input.min_subtotal ?? input.minSubtotal, 'الحد الأدنى للطلب') ?? 0;
  const maxDiscount = optionalMoney(input.max_discount ?? input.maxDiscount, 'سقف الخصم');
  if (maxDiscount !== null && maxDiscount <= 0) throw couponError('سقف الخصم يجب أن يكون أكبر من صفر');
  let startsAt = optionalDate(input.starts_at ?? input.startsAt, 'تاريخ البداية');
  let endsAt = optionalDate(input.ends_at ?? input.endsAt, 'تاريخ النهاية');
  // A plain end date from the admin form means "valid through that day".
  const rawEnd = String(input.ends_at ?? input.endsAt ?? '').trim();
  if (endsAt && /^\d{4}-\d{2}-\d{2}$/.test(rawEnd)) {
    endsAt = new Date(new Date(endsAt).getTime() + 86399999).toISOString();
  }
  if (startsAt && endsAt && startsAt > endsAt) throw couponError('تاريخ النهاية يجب أن يكون بعد تاريخ البداية');
  const usageLimit = optionalPositiveInt(input.usage_limit ?? input.usageLimit, 'حد الاستعمال الإجمالي');
  const perCustomerLimit = optionalPositiveInt(input.per_customer_limit ?? input.perCustomerLimit, 'حد الاستعمال لكل زبون');
  const activeRaw = input.active;
  const active = activeRaw == null ? true : (activeRaw === true || activeRaw === 1 || activeRaw === '1' || activeRaw === 'true' || activeRaw === 'on');
  return {
    code,
    description: String(input.description || '').trim().slice(0, 300),
    discount_type: discountType,
    discount_value: discountValue,
    min_subtotal: minSubtotal,
    max_discount: maxDiscount,
    starts_at: startsAt,
    ends_at: endsAt,
    usage_limit: usageLimit,
    per_customer_limit: perCustomerLimit,
    active
  };
}

// Discount for a subtotal given coupon terms (snapshot or live row).
// Returns 0 when the subtotal is below the coupon minimum.
function couponDiscount(terms, subtotal) {
  const base = round(subtotal);
  if (!terms || !Number.isFinite(base) || base <= 0) return 0;
  if (base < round(terms.min_subtotal || 0)) return 0;
  let discount = terms.discount_type === 'percent'
    ? round(base * Number(terms.discount_value) / 100)
    : round(terms.discount_value);
  if (terms.max_discount != null) discount = Math.min(discount, round(terms.max_discount));
  return Math.max(0, Math.min(base, discount));
}

// Validate a live coupon row for redemption. usage counts exclude cancelled orders.
// Throws Arabic errors; returns the discount amount.
function validateCouponForUse(coupon, { subtotal, totalUses = 0, customerUses = 0, now = new Date() } = {}) {
  if (!coupon) throw couponError('رمز الكوبون غير موجود', 404);
  const active = coupon.active === true || coupon.active === 1;
  if (!active) throw couponError('هذا الكوبون موقوف حالياً');
  const at = now instanceof Date ? now : new Date(now);
  if (coupon.starts_at && at < new Date(coupon.starts_at)) throw couponError('هذا الكوبون لم يبدأ بعد');
  if (coupon.ends_at && at > new Date(coupon.ends_at)) throw couponError('انتهت صلاحية هذا الكوبون');
  if (round(subtotal) < round(coupon.min_subtotal || 0)) {
    throw couponError('الحد الأدنى للطلب لاستعمال هذا الكوبون هو ' + round(coupon.min_subtotal) + ' د.م.');
  }
  if (coupon.usage_limit != null && Number(totalUses) >= Number(coupon.usage_limit)) {
    throw couponError('استُنفد حد استعمال هذا الكوبون', 409);
  }
  if (coupon.per_customer_limit != null && Number(customerUses) >= Number(coupon.per_customer_limit)) {
    throw couponError('لقد استعملت هذا الكوبون الحد الأقصى المسموح به', 409);
  }
  const discount = couponDiscount(coupon, subtotal);
  if (discount <= 0) throw couponError('هذا الكوبون لا يمنح أي خصم على هذا الطلب');
  return discount;
}

// A coupon is a public homepage offer only while enabled, inside its date
// window, and not exhausted against its total usage limit.
function isActiveOffer(coupon, now = new Date()) {
  if (!coupon) return false;
  if (!(coupon.active === true || coupon.active === 1)) return false;
  const at = now instanceof Date ? now : new Date(now);
  if (coupon.starts_at && at < new Date(coupon.starts_at)) return false;
  if (coupon.ends_at && at > new Date(coupon.ends_at)) return false;
  if (coupon.usage_limit != null && Number(coupon.used_count || 0) >= Number(coupon.usage_limit)) return false;
  return true;
}

// Public-safe offer shape for the homepage (no usage internals beyond terms).
function publicOffers(rows, { now = new Date(), limit = 6 } = {}) {
  return (rows || [])
    .filter(row => isActiveOffer(row, now))
    .sort((a, b) => {
      const ea = a.ends_at ? new Date(a.ends_at).getTime() : Infinity;
      const eb = b.ends_at ? new Date(b.ends_at).getTime() : Infinity;
      return ea - eb || Number(b.id || 0) - Number(a.id || 0);
    })
    .slice(0, Math.max(0, limit))
    .map(row => ({
      code: row.code,
      description: row.description || '',
      discount_type: row.discount_type,
      discount_value: Number(row.discount_value),
      min_subtotal: Number(row.min_subtotal || 0),
      max_discount: row.max_discount == null ? null : Number(row.max_discount),
      ends_at: row.ends_at || null
    }));
}

module.exports = { round, normalizeCouponCode, normalizeCouponInput, couponDiscount, validateCouponForUse, couponError, isActiveOffer, publicOffers };
