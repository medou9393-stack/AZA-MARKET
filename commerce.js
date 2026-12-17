'use strict';

const crypto = require('crypto');
const { db, transaction } = require('./database');
const { makeOrderToken, verifyOrderToken } = require('./qr');
const { normalizeCouponCode, validateCouponForUse, couponDiscount } = require('./coupons');

function round(value) { return Math.round((Number(value) + Number.EPSILON) * 100) / 100; }
function requireOpenCashSession() {
  const session = db.prepare("SELECT id FROM cash_sessions WHERE status='open' LIMIT 1").get();
  if (!session) throw Object.assign(new Error('يجب فتح وردية الصندوق قبل تسجيل العملية النقدية'), { status: 409 });
  return session;
}
function deliveryFee(subtotal, fulfillment) {
  return fulfillment === 'delivery' ? Math.ceil(Number(subtotal) / 600) * 10 : 0;
}
function uniqueRef(prefix) {
  const d = new Date();
  const date = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `${prefix}-${date}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}
function event(orderId, status, note, actor) {
  db.prepare('INSERT INTO order_events (order_id,status,note,actor_name) VALUES (?,?,?,?)')
    .run(orderId, status, note || '', actor || 'النظام');
}
function notifyCustomer(orderId, title, message) {
  const order = db.prepare('SELECT user_id FROM orders WHERE id=?').get(orderId);
  if (order?.user_id) db.prepare('INSERT INTO notifications (user_id,order_id,type,title,message) VALUES (?,?,?,?,?)')
    .run(order.user_id, orderId, 'order', title, message);
}
function stockMovement(productId, type, quantity, referenceType, referenceId, note) {
  const p = db.prepare('SELECT stock,reserved FROM products WHERE id=?').get(productId);
  db.prepare(`INSERT INTO stock_movements
    (product_id,type,quantity,stock_after,reserved_after,reference_type,reference_id,note)
    VALUES (?,?,?,?,?,?,?,?)`).run(productId, type, quantity, p.stock, p.reserved, referenceType, referenceId, note || '');
}

function couponUsage(couponId, userId) {
  const total = db.prepare("SELECT COUNT(*) AS c FROM coupon_redemptions WHERE coupon_id=? AND status='active'").get(couponId).c;
  const customer = userId
    ? db.prepare("SELECT COUNT(*) AS c FROM coupon_redemptions WHERE coupon_id=? AND user_id=? AND status='active'").get(couponId, userId).c
    : 0;
  return { total, customer };
}
// Server-side coupon check against a subtotal computed from database prices.
function quoteCoupon({ code, userId, subtotal }) {
  const normalized = normalizeCouponCode(code);
  if (!normalized) throw Object.assign(new Error('أدخل رمز الكوبون'), { status: 400 });
  const coupon = db.prepare('SELECT * FROM coupons WHERE code=? COLLATE NOCASE').get(normalized);
  const usage = coupon ? couponUsage(coupon.id, userId) : { total: 0, customer: 0 };
  const discount = validateCouponForUse(coupon, { subtotal, totalUses: usage.total, customerUses: usage.customer });
  return { coupon, discount };
}
function releaseCouponRedemption(orderId) {
  const redemption = db.prepare("SELECT * FROM coupon_redemptions WHERE order_id=? AND status='active'").get(orderId);
  if (!redemption) return;
  db.prepare("UPDATE coupon_redemptions SET status='released',released_at=datetime('now') WHERE id=?").run(redemption.id);
  db.prepare("UPDATE coupons SET used_count=MAX(0,used_count-1),updated_at=datetime('now') WHERE id=?").run(redemption.coupon_id);
}

function createOrder({ user, customerName, phone, address, fulfillment, notes, items, couponCode }) {
  if (!Array.isArray(items) || !items.length) throw Object.assign(new Error('السلة فارغة'), { status: 400 });
  if (!['pickup', 'delivery'].includes(fulfillment)) throw Object.assign(new Error('طريقة الاستلام غير صحيحة'), { status: 400 });
  if (fulfillment === 'delivery' && !String(address || '').trim()) throw Object.assign(new Error('عنوان التوصيل مطلوب'), { status: 400 });

  return transaction(() => {
    const cleanItems = [];
    for (const raw of items) {
      const product = db.prepare('SELECT * FROM products WHERE id=? AND active=1').get(Number(raw.product_id ?? raw.id));
      const quantity = round(raw.quantity);
      if (!product) throw Object.assign(new Error('أحد المنتجات غير متوفر'), { status: 400 });
      if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 999) throw Object.assign(new Error('الكمية غير صحيحة'), { status: 400 });
      const available = round(product.stock - product.reserved);
      if (available < quantity) throw Object.assign(new Error(`الكمية المتوفرة من ${product.name_ar} هي ${available}`), { status: 409 });
      cleanItems.push({ product, quantity });
    }
    const subtotal = round(cleanItems.reduce((sum, i) => sum + i.product.selling_price * i.quantity, 0));
    const fee = deliveryFee(subtotal, fulfillment);
    // Coupon is revalidated inside the order transaction; client totals are ignored.
    let coupon = null, discount = 0;
    if (normalizeCouponCode(couponCode)) {
      ({ coupon, discount } = quoteCoupon({ code: couponCode, userId: user?.id || null, subtotal }));
    }
    const total = round(subtotal - discount + fee);
    const orderNumber = uniqueRef('AZA');
    const result = db.prepare(`INSERT INTO orders
      (order_number,user_id,customer_name,phone,address,fulfillment,payment_method,payment_status,products_subtotal,delivery_fee,total,quoted_total,notes,
       coupon_id,coupon_code,coupon_discount_type,coupon_discount_value,coupon_min_subtotal,coupon_max_discount,discount_amount)
      VALUES (?,?,?,?,?,?,'cash','unpaid',?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      orderNumber, user?.id || null, customerName || user?.name || '', phone || user?.phone || '',
      address || user?.address || '', fulfillment, subtotal, fee, total, total, String(notes || '').slice(0, 1000),
      coupon?.id || null, coupon?.code || '', coupon?.discount_type || null, coupon?.discount_value ?? null,
      coupon?.min_subtotal || 0, coupon?.max_discount ?? null, discount
    );
    if (coupon) {
      db.prepare('INSERT INTO coupon_redemptions (coupon_id,order_id,user_id,discount_amount) VALUES (?,?,?,?)')
        .run(coupon.id, result.lastInsertRowid, user?.id || null, discount);
      db.prepare("UPDATE coupons SET used_count=used_count+1,updated_at=datetime('now') WHERE id=?").run(coupon.id);
    }
    const orderId = result.lastInsertRowid;
    const insertItem = db.prepare(`INSERT INTO order_items
      (order_id,product_id,name_snapshot,unit_snapshot,price_snapshot,cost_snapshot,quantity_ordered,quantity_actual)
      VALUES (?,?,?,?,?,?,?,?)`);
    cleanItems.forEach(i => insertItem.run(orderId, i.product.id, i.product.name_ar, i.product.unit,
      i.product.selling_price, i.product.purchase_price, i.quantity, i.quantity));
    event(orderId, 'NEW', 'تم استلام الطلب', 'العميل');
    return { id: orderId, order_number: orderNumber, total, subtotal, delivery_fee: fee, discount, coupon_code: coupon?.code || '' };
  });
}

function confirmOrder(orderId, actorName) {
  return transaction(() => {
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
    if (!order) throw Object.assign(new Error('الطلب غير موجود'), { status: 404 });
    if (order.status !== 'NEW') throw Object.assign(new Error('لا يمكن تأكيد هذا الطلب في حالته الحالية'), { status: 409 });
    const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(orderId);
    for (const item of items) {
      const p = db.prepare('SELECT * FROM products WHERE id=?').get(item.product_id);
      if (!p || p.stock - p.reserved < item.quantity_ordered) {
        throw Object.assign(new Error(`المخزون غير كافٍ: ${item.name_snapshot}`), { status: 409 });
      }
    }
    for (const item of items) {
      db.prepare('UPDATE products SET reserved=reserved+?,updated_at=datetime(\'now\') WHERE id=?').run(item.quantity_ordered, item.product_id);
      stockMovement(item.product_id, 'reservation', item.quantity_ordered, 'order', orderId, 'حجز المخزون للطلب');
    }
    const token = makeOrderToken(orderId);
    db.prepare(`UPDATE orders SET status='CONFIRMED',qr_token=?,confirmed_at=datetime('now'),updated_at=datetime('now') WHERE id=?`).run(token, orderId);
    event(orderId, 'CONFIRMED', 'تم تأكيد الطلب وحجز المخزون', actorName || 'الإدارة');
    notifyCustomer(orderId, 'تم تأكيد طلبك', `طلبك ${order.order_number} مؤكد الآن وقيد التحضير.`);
    return token;
  });
}

function cancelOrder(orderId, actorName, reason) {
  return transaction(() => {
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
    if (!order) throw Object.assign(new Error('الطلب غير موجود'), { status: 404 });
    if (!['NEW', 'CONFIRMED', 'PREPARING'].includes(order.status)) throw Object.assign(new Error('لا يمكن إلغاء الطلب في هذه المرحلة'), { status: 409 });
    const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(orderId);
    for (const item of items) {
      if (order.status !== 'NEW') {
        db.prepare('UPDATE products SET reserved=MAX(0,reserved-?),updated_at=datetime(\'now\') WHERE id=?').run(item.quantity_actual, item.product_id);
        stockMovement(item.product_id, 'release', -item.quantity_actual, 'order', orderId, 'تحرير الحجز بعد الإلغاء');
      }
    }
    releaseCouponRedemption(orderId);
    db.prepare(`UPDATE orders SET status='CANCELLED',updated_at=datetime('now') WHERE id=?`).run(orderId);
    event(orderId, 'CANCELLED', reason || 'تم إلغاء الطلب', actorName || 'الإدارة');
    notifyCustomer(orderId, 'تم إلغاء طلبك', `تم إلغاء الطلب ${order.order_number}.`);
  });
}

function updatePicking(orderId, rows, actorName) {
  return transaction(() => {
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
    if (!order) throw Object.assign(new Error('الطلب غير موجود'), { status: 404 });
    if (!['CONFIRMED', 'PREPARING'].includes(order.status)) throw Object.assign(new Error('الطلب ليس في مرحلة التحضير'), { status: 409 });
    const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(orderId);
    for (const item of items) {
      const input = rows.find(r => Number(r.id) === item.id);
      if (!input) continue;
      const actual = round(input.actual);
      if (!Number.isFinite(actual) || actual < 0 || actual > item.quantity_ordered) throw Object.assign(new Error('الكمية الفعلية غير صحيحة'), { status: 400 });
      if (actual < item.quantity_ordered && !String(input.missing_reason || '').trim()) throw Object.assign(new Error('سبب النقص مطلوب'), { status: 400 });
      if (actual > item.quantity_actual) {
        const p = db.prepare('SELECT stock,reserved FROM products WHERE id=?').get(item.product_id);
        if (p.stock - p.reserved < actual - item.quantity_actual) throw Object.assign(new Error(`لا يوجد مخزون إضافي لـ ${item.name_snapshot}`), { status: 409 });
        const difference = actual - item.quantity_actual;
        db.prepare('UPDATE products SET reserved=reserved+? WHERE id=?').run(difference, item.product_id);
        stockMovement(item.product_id, 'reservation', difference, 'order', orderId, 'زيادة الكمية المحجوزة بعد مراجعة الوزن');
      } else if (actual < item.quantity_actual) {
        const difference = item.quantity_actual - actual;
        db.prepare('UPDATE products SET reserved=MAX(0,reserved-?) WHERE id=?').run(difference, item.product_id);
        stockMovement(item.product_id, 'release', -difference, 'order', orderId, 'تحرير كمية غير متوفرة');
      }
      db.prepare(`UPDATE order_items SET quantity_actual=?,reviewed=1,collected=?,missing_reason=? WHERE id=?`)
        .run(actual, actual === item.quantity_ordered ? 1 : 0, String(input.missing_reason || '').slice(0, 300), item.id);
    }
    const updated = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(orderId);
    const subtotal = round(updated.reduce((sum, i) => sum + i.price_snapshot * i.quantity_actual, 0));
    const fee = deliveryFee(subtotal, order.fulfillment);
    // Recompute the discount from the terms snapshotted on the order.
    const discount = order.coupon_code ? couponDiscount({
      discount_type: order.coupon_discount_type, discount_value: order.coupon_discount_value,
      min_subtotal: order.coupon_min_subtotal, max_discount: order.coupon_max_discount
    }, subtotal) : 0;
    const finalTotal = round(subtotal - discount + fee);
    const needsApproval = Math.abs(finalTotal - Number(order.quoted_total || order.total)) > 0.009;
    db.prepare(`UPDATE orders SET products_subtotal=?,delivery_fee=?,discount_amount=?,total=?,customer_approval_status=?,customer_approved_at=NULL,status='PREPARING',updated_at=datetime('now') WHERE id=?`)
      .run(subtotal, fee, discount, finalTotal, needsApproval ? 'pending' : 'not_required', orderId);
    if (order.coupon_code) db.prepare("UPDATE coupon_redemptions SET discount_amount=? WHERE order_id=? AND status='active'").run(discount, orderId);
    if (needsApproval) {
      event(orderId, 'PREPARING', `تغير المبلغ بعد الوزن: المبلغ الأصلي ${round(order.quoted_total || order.total)} درهم، والمبلغ النهائي ${finalTotal} درهم. في انتظار موافقة الزبون.`, actorName || 'الإدارة');
      notifyCustomer(orderId, 'موافقتك مطلوبة على المبلغ النهائي', `تغير مبلغ طلبك إلى ${finalTotal} درهم بعد الوزن. راجع الطلب للموافقة أو الرفض.`);
    }
    if (order.status === 'CONFIRMED') event(orderId, 'PREPARING', 'بدء تحضير الطلب', actorName || 'الإدارة');
  });
}

function respondToFinalPrice(orderId, userId, approved) {
  return transaction(() => {
    const order = db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(orderId, userId);
    if (!order) throw Object.assign(new Error('الطلب غير موجود'), { status: 404 });
    if (order.customer_approval_status !== 'pending' || !['CONFIRMED', 'PREPARING'].includes(order.status)) {
      throw Object.assign(new Error('لا توجد موافقة معلقة على هذا الطلب'), { status: 409 });
    }
    if (!approved) {
      const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(orderId);
      for (const item of items) {
        db.prepare("UPDATE products SET reserved=MAX(0,reserved-?),updated_at=datetime('now') WHERE id=?")
          .run(item.quantity_actual, item.product_id);
        stockMovement(item.product_id, 'release', -item.quantity_actual, 'order', orderId, 'تحرير الحجز بعد رفض الثمن النهائي');
      }
      releaseCouponRedemption(orderId);
      db.prepare("UPDATE orders SET status='CANCELLED',customer_approval_status='rejected',updated_at=datetime('now') WHERE id=?").run(orderId);
      event(orderId, 'CANCELLED', 'رفض الزبون المبلغ النهائي بعد الوزن', 'الزبون');
      notifyCustomer(orderId, 'تم إلغاء الطلب', 'تم إلغاء الطلب وتحرير المخزون بعد رفض المبلغ النهائي.');
      return true;
    }
    db.prepare("UPDATE orders SET customer_approval_status='approved',customer_approved_at=datetime('now'),updated_at=datetime('now') WHERE id=?").run(orderId);
    event(orderId, 'PREPARING', `وافق الزبون على المبلغ النهائي ${order.total} درهم`, 'الزبون');
    notifyCustomer(orderId, 'تم تسجيل موافقتك', 'تم تسجيل موافقتك على المبلغ النهائي. سيكمل المتجر تجهيز طلبك.');
    return true;
  });
}

function markReady(orderId, actorName) {
  return transaction(() => {
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
    if (!order || !['CONFIRMED', 'PREPARING'].includes(order.status)) throw Object.assign(new Error('الطلب ليس جاهزاً للمعالجة'), { status: 409 });
    if (order.customer_approval_status === 'pending') throw Object.assign(new Error('يجب انتظار موافقة الزبون على المبلغ النهائي'), { status: 409 });
    if (order.customer_approval_status === 'rejected') throw Object.assign(new Error('الزبون رفض المبلغ النهائي، يجب إلغاء الطلب'), { status: 409 });
    const unreviewed = db.prepare('SELECT COUNT(*) AS count FROM order_items WHERE order_id=? AND reviewed=0').get(orderId).count;
    if (unreviewed) throw Object.assign(new Error('يجب مراجعة جميع المنتجات أولاً'), { status: 409 });
    db.prepare(`UPDATE orders SET status='READY_FOR_PICKUP',ready_at=datetime('now'),updated_at=datetime('now') WHERE id=?`).run(orderId);
    event(orderId, 'READY_FOR_PICKUP', order.fulfillment === 'delivery' ? 'الطلب جاهز للتوصيل' : 'الطلب جاهز للاستلام', actorName || 'الإدارة');
    notifyCustomer(orderId, order.fulfillment === 'delivery' ? 'طلبك جاهز للتوصيل' : 'طلبك جاهز للاستلام', `الطلب ${order.order_number} جاهز. اعرض رمز QR عند الاستلام.`);
  });
}

function dispatchOrder(orderId, actorName) {
  return transaction(() => {
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
    if (!order || order.status !== 'READY_FOR_PICKUP' || order.fulfillment !== 'delivery') throw Object.assign(new Error('لا يمكن إرسال هذا الطلب للتوصيل'), { status: 409 });
    db.prepare(`UPDATE orders SET status='OUT_FOR_DELIVERY',updated_at=datetime('now') WHERE id=?`).run(orderId);
    event(orderId, 'OUT_FOR_DELIVERY', 'خرج الطلب للتوصيل', actorName || 'الإدارة');
  });
}

function finalizeOrder(orderId, actorName, viaQr = false) {
  return transaction(() => {
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
    if (!order) throw Object.assign(new Error('الطلب غير موجود'), { status: 404 });
    if (order.handover_confirmed_at || order.status === 'DELIVERED') throw Object.assign(new Error('تم تأكيد تسليم هذا الطلب مسبقاً'), { status: 409 });
    if (!['READY_FOR_PICKUP', 'OUT_FOR_DELIVERY'].includes(order.status)) throw Object.assign(new Error('الطلب غير جاهز للتسليم'), { status: 409 });
    if (viaQr && order.fulfillment === 'delivery' && order.status !== 'OUT_FOR_DELIVERY') throw Object.assign(new Error('طلب التوصيل لم يُرسل بعد'), { status: 409 });
    if (viaQr && order.fulfillment === 'pickup' && order.status !== 'READY_FOR_PICKUP') throw Object.assign(new Error('طلب الاستلام ليس جاهزاً'), { status: 409 });
    const paymentMethod = ['cash','card','bank','other'].includes(String(order.payment_method||'cash').toLowerCase())
      ? String(order.payment_method||'cash').toLowerCase() : 'unknown';
    if (paymentMethod === 'cash') requireOpenCashSession();
    const items = db.prepare('SELECT * FROM order_items WHERE order_id=? AND quantity_actual>0').all(orderId);
    if (items.some(i => !i.reviewed)) throw Object.assign(new Error('يجب إكمال فرز الطلب أولاً'), { status: 409 });
    let costTotal = 0;
    for (const item of items) {
      const p = db.prepare('SELECT stock,reserved FROM products WHERE id=?').get(item.product_id);
      if (!p || p.stock < item.quantity_actual || p.reserved < item.quantity_actual) throw Object.assign(new Error(`تعذر خصم المخزون: ${item.name_snapshot}`), { status: 409 });
      db.prepare('UPDATE products SET stock=stock-?,reserved=reserved-?,updated_at=datetime(\'now\') WHERE id=?')
        .run(item.quantity_actual, item.quantity_actual, item.product_id);
      costTotal += item.cost_snapshot * item.quantity_actual;
      stockMovement(item.product_id, 'sale', -item.quantity_actual, 'order', orderId, 'خصم بعد إتمام البيع');
    }
    const receipt = uniqueRef('REC');
    const discount = round(order.discount_amount || 0);
    const result = db.prepare(`INSERT INTO sales
      (receipt_number,order_id,customer_id,subtotal,discount,coupon_code,delivery_fee,total,paid,cost_total,gross_profit,payment_method)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(receipt, orderId, order.user_id, order.products_subtotal,
      discount, order.coupon_code || '', order.delivery_fee, order.total, order.total, round(costTotal),
      round(order.products_subtotal - discount - costTotal), paymentMethod);
    const insertSaleItem = db.prepare(`INSERT INTO sale_items
      (sale_id,product_id,name_snapshot,unit_snapshot,quantity,unit_price,unit_cost,line_total,line_cost)
      VALUES (?,?,?,?,?,?,?,?,?)`);
    items.forEach(i => insertSaleItem.run(result.lastInsertRowid, i.product_id, i.name_snapshot, i.unit_snapshot,
      i.quantity_actual, i.price_snapshot, i.cost_snapshot, round(i.price_snapshot * i.quantity_actual), round(i.cost_snapshot * i.quantity_actual)));
    db.prepare(`UPDATE orders SET status='DELIVERED',payment_status='paid',delivered_at=datetime('now'),handover_confirmed_at=datetime('now'),updated_at=datetime('now') WHERE id=?`).run(orderId);
    event(orderId, 'DELIVERED', viaQr ? 'تم التسليم عبر مسح رمز QR' : 'تم تأكيد التسليم', actorName || 'الإدارة');
    return { receipt_number: receipt, sale_id: result.lastInsertRowid };
  });
}

function scanOrder(token) {
  const valid = verifyOrderToken(token);
  if (!valid) throw Object.assign(new Error('رمز QR غير صالح'), { status: 400 });
  const order = db.prepare('SELECT * FROM orders WHERE id=? AND qr_token=?').get(valid.orderId, token);
  if (!order) throw Object.assign(new Error('الرمز غير مرتبط بطلب صالح'), { status: 404 });
  if (order.status === 'DELIVERED' || order.handover_confirmed_at) throw Object.assign(new Error('تم تسليم هذا الطلب مسبقاً'), { status: 409 });
  if (order.status === 'CANCELLED') throw Object.assign(new Error('هذا الطلب ملغى'), { status: 409 });
  return order;
}

function createPosSale({ items, paid, discount = 0, customerId = null, cashierName, paymentMethod = 'cash', idempotencyKey, audit = null }) {
  const key = String(idempotencyKey || '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(key)) {
    throw Object.assign(new Error('معرّف عملية البيع غير صالح. حدّث صفحة نقطة البيع وحاول مجدداً.'), { status: 400 });
  }
  const payload = {
    items: Array.isArray(items) ? items.map(item => ({ product_id: Number(item.product_id), quantity: Number(item.quantity) }))
      .sort((a, b) => a.product_id - b.product_id) : items,
    paid: Number(paid), discount: Number(discount),
    customerId: customerId == null || customerId === '' ? null : Number(customerId),
    cashierName: String(cashierName || ''),
    paymentMethod: String(paymentMethod || 'cash').toLowerCase()
  };
  const payloadHash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return transaction(() => {
    const previous = db.prepare('SELECT id,receipt_number,total,change_amount,idempotency_payload_hash FROM sales WHERE idempotency_key=?').get(key);
    if (previous) {
      if (previous.idempotency_payload_hash !== payloadHash) {
        throw Object.assign(new Error('استُعمل معرّف العملية لبيع مختلف. حدّث صفحة نقطة البيع قبل إعادة المحاولة.'), { status: 409 });
      }
      return { id: previous.id, receipt_number: previous.receipt_number, total: previous.total,
        change: previous.change_amount, replayed: true };
    }
    requireOpenCashSession();
    if (!Array.isArray(items) || !items.length) throw Object.assign(new Error('السلة فارغة'), { status: 400 });
    const combined = new Map();
    for (const raw of items) {
      const productId = Number(raw.product_id);
      const qty = round(raw.quantity);
      if (!Number.isSafeInteger(productId) || productId <= 0 || !Number.isFinite(qty) || qty <= 0) {
        throw Object.assign(new Error('منتج غير صالح في السلة'), { status: 400 });
      }
      const existing = combined.get(productId);
      if (existing) existing.qty = round(existing.qty + qty);
      else {
        const p = db.prepare('SELECT * FROM products WHERE id=? AND active=1').get(productId);
        if (!p) throw Object.assign(new Error('منتج غير صالح في السلة'), { status: 400 });
        combined.set(productId, { p, qty });
      }
    }
    const lines = [...combined.values()];
    for (const { p, qty } of lines) {
      const available = round(p.stock - p.reserved);
      if (available < qty) throw Object.assign(new Error(`المخزون المتاح غير كافٍ: ${p.name_ar} (المتاح ${available})`), { status: 409 });
    }
    const subtotal = round(lines.reduce((s, i) => s + i.p.selling_price * i.qty, 0));
    const requestedDiscount = round(discount);
    if (!Number.isFinite(requestedDiscount)) throw Object.assign(new Error('قيمة التخفيض غير صحيحة'), { status: 400 });
    const safeDiscount = Math.min(subtotal, Math.max(0, requestedDiscount));
    const total = round(subtotal - safeDiscount);
    const cash = round(paid);
    if (!Number.isFinite(subtotal) || !Number.isFinite(total) || !Number.isFinite(cash) || cash < total) {
      throw Object.assign(new Error('المبلغ المدفوع أو إجمالي البيع غير صحيح'), { status: 400 });
    }
    const method = String(paymentMethod || 'cash').toLowerCase();
    if (!['cash','card','bank','other'].includes(method)) throw Object.assign(new Error('طريقة أداء غير صالحة'), { status: 400 });
    const receipt = uniqueRef('REC');
    const cost = round(lines.reduce((s, i) => s + i.p.purchase_price * i.qty, 0));
    const result = db.prepare(`INSERT INTO sales
      (receipt_number,customer_id,subtotal,discount,total,paid,change_amount,cost_total,gross_profit,payment_method,idempotency_key,idempotency_payload_hash)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(receipt, customerId || null, subtotal, safeDiscount, total, cash,
      round(cash - total), cost, round(total - cost), method, key, payloadHash);
    const insert = db.prepare(`INSERT INTO sale_items
      (sale_id,product_id,name_snapshot,unit_snapshot,quantity,unit_price,unit_cost,line_total,line_cost)
      VALUES (?,?,?,?,?,?,?,?,?)`);
    lines.forEach(({ p, qty }) => {
      insert.run(result.lastInsertRowid, p.id, p.name_ar, p.unit, qty, p.selling_price, p.purchase_price, round(qty * p.selling_price), round(qty * p.purchase_price));
      db.prepare('UPDATE products SET stock=stock-?,updated_at=datetime(\'now\') WHERE id=?').run(qty, p.id);
      stockMovement(p.id, 'sale', -qty, 'sale', result.lastInsertRowid, 'بيع عبر نقطة البيع');
    });
    const sale = { id: result.lastInsertRowid, receipt_number: receipt, total, change: round(cash - total) };
    if (typeof audit === 'function') audit(sale);
    return sale;
  });
}

function returnSale(saleId, productId, quantity, reason, restock, actorName, audit = null, refundMethod = 'unknown') {
  return transaction(() => {
    requireOpenCashSession();
    const sale = db.prepare('SELECT * FROM sales WHERE id=?').get(saleId);
    if (!sale) throw Object.assign(new Error('البيع غير موجود'), { status: 404 });
    const item = db.prepare('SELECT * FROM sale_items WHERE sale_id=? AND product_id=?').get(saleId, productId);
    const qty = round(quantity);
    if (!item || !Number.isFinite(qty) || qty <= 0) throw Object.assign(new Error('منتج الإرجاع غير صالح'), { status: 400 });
    const already = db.prepare('SELECT COALESCE(SUM(quantity),0) AS qty,COALESCE(SUM(amount),0) AS amount FROM sale_returns WHERE sale_id=? AND product_id=?').get(saleId, productId);
    if (round(Number(already.qty) + qty) > item.quantity) throw Object.assign(new Error('كمية الإرجاع أكبر من الكمية المبيعة'), { status: 400 });
    const productTotal = Number(sale.total) - Number(sale.delivery_fee || 0);
    const refundFactor = Number(sale.subtotal) > 0 ? productTotal / Number(sale.subtotal) : 1;
    const cumulativeRefund = round(item.unit_price * (Number(already.qty) + qty) * refundFactor);
    const amount = round(Math.max(0, cumulativeRefund - Number(already.amount || 0)));
    const method = String(refundMethod || 'unknown').toLowerCase();
    if (!['cash','card','bank','other','unknown'].includes(method)) throw Object.assign(new Error('طريقة رد المبلغ غير صالحة'), { status: 400 });
    db.prepare('INSERT INTO sale_returns (sale_id,product_id,quantity,amount,cost_amount,restock,refund_method,reason) VALUES (?,?,?,?,?,?,?,?)')
      .run(saleId, productId, qty, amount, round(item.unit_cost * qty), restock ? 1 : 0, method, String(reason || '').slice(0, 300));
    if (restock) {
      db.prepare('UPDATE products SET stock=stock+?,updated_at=datetime(\'now\') WHERE id=?').run(qty, productId);
      stockMovement(productId, 'return', qty, 'sale_return', saleId, reason || 'إرجاع بيع');
    }
    const remaining = db.prepare(`SELECT COUNT(*) AS count FROM sale_items i
      LEFT JOIN (SELECT product_id,SUM(quantity) AS quantity FROM sale_returns WHERE sale_id=? GROUP BY product_id) r
        ON r.product_id=i.product_id
      WHERE i.sale_id=? AND COALESCE(r.quantity,0)<i.quantity`).get(saleId, saleId).count;
    const status = remaining === 0 ? 'returned' : 'partial_return';
    db.prepare('UPDATE sales SET status=? WHERE id=?').run(status, saleId);
    const result = { amount, status };
    if (typeof audit === 'function') audit(result);
    return result;
  });
}

function receivePurchase({ supplierId, reference, paid = 0, paidMethod = 'cash', notes, items, audit = null }) {
  return transaction(() => {
    if (!Array.isArray(items) || !items.length) throw Object.assign(new Error('أضف منتجاً واحداً على الأقل'), { status: 400 });
    const supplier = db.prepare('SELECT * FROM suppliers WHERE id=? AND active=1').get(supplierId);
    if (!supplier) throw Object.assign(new Error('المورد غير موجود'), { status: 400 });
    let total = 0;
    const lines = items.map(raw => {
      const p = db.prepare('SELECT * FROM products WHERE id=?').get(Number(raw.product_id));
      const qty = round(raw.quantity), cost = round(raw.unit_cost);
      if (!p || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(cost) || cost < 0) {
        throw Object.assign(new Error('بيانات شراء غير صحيحة'), { status: 400 });
      }
      total += qty * cost;
      if (!Number.isFinite(total)) throw Object.assign(new Error('إجمالي المشتريات غير صالح'), { status: 400 });
      return { p, qty, cost };
    });
    total = round(total);
    const cash = round(paid);
    if (!Number.isFinite(cash) || cash < 0 || cash > total) {
      throw Object.assign(new Error('المبلغ المدفوع يجب أن يكون بين صفر وإجمالي المشتريات'), { status: 400 });
    }
    const paymentMethod = String(paidMethod || 'cash').toLowerCase();
    if (!['cash','card','bank','other'].includes(paymentMethod)) throw Object.assign(new Error('طريقة أداء المشتريات غير صالحة'), { status: 400 });
    if (cash > 0 && paymentMethod === 'cash') requireOpenCashSession();
    const result = db.prepare(`INSERT INTO purchases (supplier_id,reference,total,paid,notes) VALUES (?,?,?,?,?)`)
      .run(supplierId, reference || uniqueRef('PUR'), total, cash, String(notes || '').slice(0, 500));
    const insert = db.prepare('INSERT INTO purchase_items (purchase_id,product_id,quantity,unit_cost,total) VALUES (?,?,?,?,?)');
    const receivedByProduct = new Map();
    lines.forEach(({ p, qty, cost }) => {
      insert.run(result.lastInsertRowid, p.id, qty, cost, round(qty * cost));
      const aggregate = receivedByProduct.get(p.id) || { product: p, quantity: 0, totalCost: 0 };
      aggregate.quantity = round(aggregate.quantity + qty);
      aggregate.totalCost = round(aggregate.totalCost + qty * cost);
      receivedByProduct.set(p.id, aggregate);
    });
    for (const { product, quantity, totalCost } of receivedByProduct.values()) {
      const previousStock = Number(product.stock);
      const nextStock = round(previousStock + quantity);
      const previousValue = previousStock * Number(product.purchase_price || 0);
      const nextAverageCost = nextStock > 0 ? round((previousValue + totalCost) / nextStock) : 0;
      db.prepare('UPDATE products SET stock=?,purchase_price=?,updated_at=datetime(\'now\') WHERE id=?')
        .run(nextStock, nextAverageCost, product.id);
      stockMovement(product.id, 'purchase', quantity, 'purchase', result.lastInsertRowid, 'استلام مشتريات');
    }
    db.prepare('UPDATE suppliers SET balance=balance+? WHERE id=?').run(round(total - cash), supplierId);
    if (cash > 0) db.prepare('INSERT INTO supplier_payments (supplier_id,amount,method,note) VALUES (?,?,?,?)').run(supplierId,cash,paymentMethod,'أداء عند استلام المشتريات: '+String(reference||'').slice(0,100));
    const purchase = { id: result.lastInsertRowid, total, balance: round(total - cash) };
    if (typeof audit === 'function') audit(purchase);
    return purchase;
  });
}

module.exports = {
  round, deliveryFee, createOrder, confirmOrder, cancelOrder, updatePicking, respondToFinalPrice, markReady,
  dispatchOrder, finalizeOrder, scanOrder, createPosSale, returnSale, receivePurchase, quoteCoupon
};
