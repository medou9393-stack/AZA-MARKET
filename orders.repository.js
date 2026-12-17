'use strict';

/**
 * Atomic order creation for the isolated PostgreSQL schema.
 * Pricing and product snapshots are read from the database, never from the
 * browser. Stock is rechecked and reserved during order confirmation.
 */
const { createAuditRepository } = require('./audit.repository');
const { makeOrderToken } = require('./qr');
const { normalizeCouponCode, validateCouponForUse, couponDiscount } = require('./coupons');

function createOrdersRepository(database) {
  if (!database || typeof database.transaction !== 'function' ||
      typeof database.one !== 'function' || typeof database.many !== 'function') {
    throw new TypeError('A transactional PostgreSQL database adapter is required');
  }
  const audit = createAuditRepository(database);

  function round(value) {
    return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
  }

  function cleanItems(items) {
    if (!Array.isArray(items) || !items.length) {
      throw Object.assign(new Error('Cart is empty'), { status: 400 });
    }
    const combined = new Map();
    for (const item of items) {
      const productId = Number(item.productId ?? item.product_id ?? item.id);
      const quantity = Number(item.quantity);
      if (!Number.isSafeInteger(productId) || productId <= 0 ||
          !Number.isFinite(quantity) || quantity <= 0 || quantity > 999) {
        throw Object.assign(new Error('Invalid product or quantity'), { status: 400 });
      }
      const normalizedQuantity = Math.round((quantity + Number.EPSILON) * 1000) / 1000;
      if (normalizedQuantity < 0.001) {
        throw Object.assign(new Error('Quantity must be at least 0.001'), { status: 400 });
      }
      const combinedQuantity = Math.round(((combined.get(productId) || 0) + normalizedQuantity + Number.EPSILON) * 1000) / 1000;
      if (combinedQuantity > 999) {
        throw Object.assign(new Error('Combined product quantity exceeds the allowed limit'), { status: 400 });
      }
      combined.set(productId, combinedQuantity);
    }
    return [...combined.entries()].sort((a, b) => a[0] - b[0])
      .map(([productId, quantity]) => ({ productId, quantity }));
  }

  // Lock the coupon row so usage limits hold under concurrent checkouts.
  async function redeemCoupon(tx, { code, userId, subtotal }) {
    const normalized = normalizeCouponCode(code);
    if (!normalized) return { coupon: null, discount: 0 };
    const coupon = await tx.one('SELECT * FROM aza_app.coupons WHERE UPPER(code)=$1 FOR UPDATE', [normalized]);
    let totalUses = 0, customerUses = 0;
    if (coupon) {
      const counts = await tx.one(
        `SELECT COUNT(*) FILTER (WHERE status='active') AS total,
                COUNT(*) FILTER (WHERE status='active' AND user_id=$2) AS customer
         FROM aza_app.coupon_redemptions WHERE coupon_id=$1`,
        [coupon.id, userId ?? null]
      );
      totalUses = Number(counts.total); customerUses = Number(counts.customer);
    }
    const discount = validateCouponForUse(coupon, { subtotal, totalUses, customerUses });
    return { coupon, discount };
  }

  async function validateCoupon(input = {}) {
    const items = cleanItems(input.items);
    return database.transaction(async tx => {
      const ids = items.map(item => item.productId);
      const products = await tx.many(
        'SELECT id,selling_price,active FROM aza_app.products WHERE id = ANY($1::bigint[])',
        [ids]
      );
      const byId = new Map(products.map(product => [Number(product.id), product]));
      let subtotal = 0;
      for (const item of items) {
        const product = byId.get(item.productId);
        if (!product || product.active !== true) throw Object.assign(new Error('أحد المنتجات غير متوفر'), { status: 400 });
        subtotal += Number(product.selling_price) * item.quantity;
      }
      subtotal = round(subtotal);
      const { coupon, discount } = await redeemCoupon(tx, {
        code: input.code ?? input.couponCode ?? input.coupon_code,
        userId: input.userId ?? input.user_id ?? null, subtotal
      });
      if (!coupon) throw Object.assign(new Error('أدخل رمز الكوبون'), { status: 400 });
      return { code: coupon.code, subtotal, discount, total: round(subtotal - discount) };
    });
  }

  async function releaseCouponRedemption(tx, orderId) {
    const redemption = await tx.one(
      "UPDATE aza_app.coupon_redemptions SET status='released',released_at=NOW() WHERE order_id=$1 AND status='active' RETURNING coupon_id",
      [orderId]
    );
    if (redemption) {
      await tx.query('UPDATE aza_app.coupons SET used_count=GREATEST(0,used_count-1),updated_at=NOW() WHERE id=$1', [redemption.coupon_id]);
    }
  }

  async function createOrder(input = {}) {
    const items = cleanItems(input.items);
    const fulfillment = input.fulfillment;
    if (!['pickup', 'delivery'].includes(fulfillment)) {
      throw Object.assign(new Error('Invalid fulfillment method'), { status: 400 });
    }
    const address = String(input.address || '').trim();
    if (fulfillment === 'delivery' && !address) {
      throw Object.assign(new Error('Delivery address is required'), { status: 400 });
    }
    const orderNumber = String(input.orderNumber || input.order_number || '').trim();
    if (!orderNumber || orderNumber.length > 64) {
      throw Object.assign(new Error('A valid order number is required'), { status: 400 });
    }
    const customerName = String(input.customerName || input.customer_name || '').trim().slice(0, 160);
    const phone = String(input.phone || '').trim().slice(0, 40);
    if (!customerName || !phone) {
      throw Object.assign(new Error('Customer name and phone are required'), { status: 400 });
    }

    return database.transaction(async tx => {
      const storeSettings = await tx.one(
        'SELECT delivery_fee_per_600,free_delivery_threshold,delivery_enabled,pickup_enabled,notify_new_orders FROM aza_app.store_settings WHERE id=1'
      ) || { delivery_fee_per_600: 10, free_delivery_threshold: null, delivery_enabled: true, pickup_enabled: true, notify_new_orders: true };
      if (fulfillment === 'delivery' && storeSettings.delivery_enabled === false) {
        throw Object.assign(new Error('Delivery is currently unavailable'), { status: 409 });
      }
      if (fulfillment === 'pickup' && storeSettings.pickup_enabled === false) {
        throw Object.assign(new Error('Store pickup is currently unavailable'), { status: 409 });
      }
      const ids = items.map(item => item.productId);
      const products = await tx.many(
        'SELECT id, sku, name_ar, unit, selling_price, purchase_price, stock, reserved, active FROM aza_app.products WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE',
        [ids]
      );
      const byId = new Map(products.map(product => [Number(product.id), product]));
      const snapshots = [];
      for (const item of items) {
        const product = byId.get(item.productId);
        if (!product || product.active !== true) {
          throw Object.assign(new Error('A product is unavailable'), { status: 404, productId: item.productId });
        }
        const available = Number(product.stock) - Number(product.reserved);
        if (!Number.isFinite(available) || available < item.quantity) {
          throw Object.assign(new Error('Insufficient available stock'), { status: 409, productId: item.productId, available });
        }
        const price = Number(product.selling_price);
        const cost = Number(product.purchase_price);
        if (!Number.isFinite(price) || price < 0 || !Number.isFinite(cost) || cost < 0 || !product.name_ar || !product.unit) {
          throw Object.assign(new Error('Product pricing or catalog data is invalid'), { status: 409, productId: item.productId });
        }
        snapshots.push({ ...item, name: product.name_ar, unit: product.unit, price, cost });
      }

      const subtotal = round(snapshots.reduce((sum, item) => sum + item.price * item.quantity, 0));
      const freeThreshold = storeSettings.free_delivery_threshold == null ? null : Number(storeSettings.free_delivery_threshold);
      const feePer600 = Number(storeSettings.delivery_fee_per_600);
      const deliveryFee = fulfillment !== 'delivery' ? 0
        : (freeThreshold !== null && subtotal >= freeThreshold ? 0 : Math.ceil(subtotal / 600) * feePer600);
      const userId = input.userId ?? input.user_id ?? null;
      const { coupon, discount } = await redeemCoupon(tx, {
        code: input.couponCode ?? input.coupon_code, userId, subtotal
      });
      const total = round(subtotal - discount + deliveryFee);
      const order = await tx.one(
        `INSERT INTO aza_app.orders
         (order_number,user_id,customer_name,phone,address,fulfillment,status,payment_method,payment_status,
          products_subtotal,delivery_fee,total,quoted_total,notes,
          coupon_id,coupon_code,coupon_discount_type,coupon_discount_value,coupon_min_subtotal,coupon_max_discount,discount_amount)
         VALUES ($1,$2,$3,$4,$5,$6,'NEW','cash','unpaid',$7,$8,$9,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         RETURNING id, order_number, status, products_subtotal, delivery_fee, discount_amount, coupon_code, total, quoted_total`,
        [orderNumber, userId, customerName, phone, address,
          fulfillment, subtotal, deliveryFee, total, String(input.notes || '').slice(0, 1000),
          coupon?.id || null, coupon?.code || '', coupon?.discount_type || null,
          coupon?.discount_value ?? null, coupon?.min_subtotal || 0, coupon?.max_discount ?? null, discount]
      );
      if (coupon) {
        await tx.query(
          'INSERT INTO aza_app.coupon_redemptions (coupon_id,order_id,user_id,discount_amount) VALUES ($1,$2,$3,$4)',
          [coupon.id, order.id, userId, discount]
        );
        await tx.query('UPDATE aza_app.coupons SET used_count=used_count+1,updated_at=NOW() WHERE id=$1', [coupon.id]);
      }

      if (storeSettings.notify_new_orders !== false) {
      await tx.query(
        `INSERT INTO aza_app.notifications (user_id,order_id,type,title,message)
         SELECT u.id,$1,'order',$2,$3 FROM aza_app.users u
         WHERE u.active=TRUE AND (u.role='admin' OR (u.role='staff' AND u.permissions @> ARRAY['orders']::text[]))`,
        [order.id, 'طلب جديد رقم ' + order.order_number, 'توصل المتجر بطلب جديد. راجع قائمة الطلبات لمعالجته.']
      );
      }

      await audit.recordInTransaction(tx, {
        actorUserId: input.actorUserId ?? input.userId ?? input.user_id ?? null,
        action: 'order.created', entityType: 'order', entityId: order.id,
        details: { status: 'NEW', total, fulfillment, itemCount: snapshots.length, coupon_code: coupon?.code || '', discount }
      });

      for (const item of snapshots) {
        await tx.query(
          `INSERT INTO aza_app.order_items
           (order_id,product_id,name_snapshot,unit_snapshot,price_snapshot,cost_snapshot,
            quantity_ordered,quantity_actual)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$7)`,
          [order.id, item.productId, item.name, item.unit, item.price, item.cost, item.quantity]
        );
      }
      await tx.query(
        "INSERT INTO aza_app.order_events (order_id,status,note,actor_name) VALUES ($1,'NEW',$2,$3)",
        [order.id, 'تم استلام الطلب', 'العميل']
      );
      return { ...order, subtotal, delivery_fee: deliveryFee, discount };
    });
  }


  
  async function listAdminOrders({ status = null, limit = 100 } = {}) {
    if (status != null && !['NEW','CONFIRMED','PREPARING','READY_FOR_PICKUP','OUT_FOR_DELIVERY','DELIVERED','CANCELLED'].includes(status)) {
      throw Object.assign(new Error('Invalid order status'), { status: 400 });
    }
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 100)));
    return database.many(
      'SELECT id,order_number,customer_name,phone,fulfillment,status,payment_status,products_subtotal,delivery_fee,discount_amount,coupon_code,total,customer_approval_status,created_at FROM aza_app.orders WHERE ($1::text IS NULL OR status=$1) ORDER BY created_at DESC,id DESC LIMIT $2',
      [status, safeLimit]
    );
  }

  async function getAdminOrder(orderId) {
    const id = Number(orderId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const order = await database.one('SELECT * FROM aza_app.orders WHERE id=$1', [id]);
    if (!order) return null;
    const [items, events] = await Promise.all([
      database.many(
        'SELECT oi.id,oi.product_id,oi.name_snapshot,oi.unit_snapshot,oi.price_snapshot,oi.cost_snapshot,oi.quantity_ordered,oi.quantity_actual,oi.reviewed,oi.collected,oi.missing_reason,p.sku FROM aza_app.order_items oi LEFT JOIN aza_app.products p ON p.id=oi.product_id WHERE oi.order_id=$1 ORDER BY oi.id',
        [id]
      ),
      database.many(
        'SELECT status,note,actor_name,created_at FROM aza_app.order_events WHERE order_id=$1 ORDER BY id',
        [id]
      )
    ]);
    return { order, items, events };
  }

async function listCustomerOrders(userId, limit = 100) {
    const ownerId = Number(userId);
    if (!Number.isSafeInteger(ownerId) || ownerId <= 0) throw Object.assign(new Error('Invalid customer id'), { status: 400 });
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 100)));
    return database.many(
      'SELECT id,order_number,status,fulfillment,payment_status,products_subtotal,delivery_fee,discount_amount,coupon_code,total,created_at FROM aza_app.orders WHERE user_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2',
      [ownerId, safeLimit]
    );
  }

  async function getCustomerOrder(orderId, userId) {
    const id = Number(orderId);
    const ownerId = Number(userId);
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(ownerId) || ownerId <= 0) return null;
    const order = await database.one(
      'SELECT * FROM aza_app.orders WHERE id=$1 AND user_id=$2',
      [id, ownerId]
    );
    if (!order) return null;
    const [items, events] = await Promise.all([
      database.many(
        'SELECT name_snapshot,unit_snapshot,price_snapshot,cost_snapshot,quantity_ordered,quantity_actual,reviewed,collected,missing_reason FROM aza_app.order_items WHERE order_id=$1 ORDER BY id',
        [id]
      ),
      database.many(
        'SELECT status,note,actor_name,created_at FROM aza_app.order_events WHERE order_id=$1 ORDER BY id',
        [id]
      )
    ]);
    return { order, items, events };
  }


  async function getOrderForTracking(orderNumber, phone) {
    const number = String(orderNumber || '').trim();
    const normalizedPhone = String(phone || '').replace(/\s/g, '').replace(/-/g, '').slice(0, 40);
    if (!number || number.length > 64 || !normalizedPhone) return null;
    const order = await database.one(
      "SELECT id, order_number, customer_name, phone, address, fulfillment, status, payment_status, products_subtotal, delivery_fee, discount_amount, coupon_code, total, quoted_total, customer_approval_status, created_at, confirmed_at, ready_at, delivered_at FROM aza_app.orders WHERE order_number = $1 AND regexp_replace(phone, '[[:space:]-]', '', 'g') = $2",
      [number, normalizedPhone]
    );
    if (!order) return null;
    const [items, events] = await Promise.all([
      database.many(
        'SELECT name_snapshot, quantity_ordered, quantity_actual, unit_snapshot, price_snapshot FROM aza_app.order_items WHERE order_id = $1 ORDER BY id',
        [order.id]
      ),
      database.many(
        'SELECT status, note, actor_name, created_at FROM aza_app.order_events WHERE order_id = $1 ORDER BY id',
        [order.id]
      )
    ]);
    return { order, items, events };
  }


  async function confirmOrder(orderId, actorName = 'الإدارة', actorUserId = null) {
    const id = Number(orderId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw Object.assign(new Error('Invalid order id'), { status: 400 });
    }
    return database.transaction(async tx => {
      const order = await tx.one(
        'SELECT id, order_number, status, qr_token, user_id FROM aza_app.orders WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (!order) throw Object.assign(new Error('Order not found'), { status: 404 });
      if (order.status !== 'NEW') {
        throw Object.assign(new Error('Order cannot be confirmed in its current state'), { status: 409 });
      }
      const items = await tx.many(
        'SELECT product_id, name_snapshot, quantity_ordered FROM aza_app.order_items WHERE order_id = $1 ORDER BY product_id FOR UPDATE',
        [id]
      );
      if (!items.length || items.some(item => item.product_id == null)) {
        throw Object.assign(new Error('Order has no valid product lines'), { status: 409 });
      }
      const combined = new Map();
      for (const item of items) {
        const productId = Number(item.product_id);
        const quantity = Number(item.quantity_ordered);
        if (!Number.isSafeInteger(productId) || !Number.isFinite(quantity) || quantity <= 0) {
          throw Object.assign(new Error('Order item data is invalid'), { status: 409 });
        }
        combined.set(productId, (combined.get(productId) || 0) + quantity);
      }
      const ids = [...combined.keys()].sort((a, b) => a - b);
      const products = await tx.many(
        'SELECT id, stock, reserved, active, low_stock_threshold, name_ar FROM aza_app.products WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE',
        [ids]
      );
      const byId = new Map(products.map(product => [Number(product.id), product]));
      for (const [productId, quantity] of combined) {
        const product = byId.get(productId);
        const available = product ? Number(product.stock) - Number(product.reserved) : 0;
        if (!product || product.active !== true || available < quantity) {
          throw Object.assign(new Error('Insufficient stock to confirm order'), { status: 409, productId, available });
        }
      }
      for (const [productId, quantity] of combined) {
        const product = byId.get(productId);
        const reserved = Number(product.reserved) + quantity;
        await tx.query(
          'UPDATE aza_app.products SET reserved = $1, updated_at = NOW() WHERE id = $2',
          [reserved, productId]
        );
        await tx.query(
          "INSERT INTO aza_app.stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,reference_id,note) VALUES ($1,'reservation',$2,$3,$4,'order',$5,$6)",
          [productId, quantity, Number(product.stock), reserved, id, 'حجز المخزون للطلب']
        );
        const threshold = Number(product.low_stock_threshold);
        const previousAvailable = Number(product.stock) - Number(product.reserved);
        const available = Number(product.stock) - reserved;
        if (Number.isFinite(threshold) && previousAvailable > threshold && available <= threshold) {
          const alertPrefs = await tx.one('SELECT notify_low_stock FROM aza_app.store_settings WHERE id=1');
          if (alertPrefs?.notify_low_stock !== false) {
            await tx.query(
              `INSERT INTO aza_app.notifications (user_id,type,title,message)
               SELECT u.id,'stock',$1,$2 FROM aza_app.users u
               WHERE u.active=TRUE AND (u.role='admin' OR
                 (u.role='staff' AND (u.permissions @> ARRAY['inventory.read']::text[] OR u.permissions @> ARRAY['inventory.adjust']::text[])))`,
              ['تنبيه: مخزون منخفض — ' + String(product.name_ar || 'منتج'), 'هبط المخزون المتاح إلى ' + available + ' بعد حجز طلب ' + order.order_number + '.']
            );
          }
        }
      }
      const qrToken = order.qr_token || makeOrderToken(id);
      await tx.query(
        "UPDATE aza_app.orders SET status='CONFIRMED', qr_token=$2, confirmed_at=NOW(), updated_at=NOW() WHERE id=$1",
        [id, qrToken]
      );
      await tx.query(
        "INSERT INTO aza_app.order_events (order_id,status,note,actor_name) VALUES ($1,'CONFIRMED',$2,$3)",
        [id, 'تم تأكيد الطلب وحجز المخزون', String(actorName || 'الإدارة').slice(0, 120)]
      );
      if (order.user_id) {
        await tx.query(
          "INSERT INTO aza_app.notifications (user_id,order_id,type,title,message) VALUES ($1,$2,'order',$3,$4)",
          [order.user_id, id, 'تم تأكيد طلبك', 'تم تأكيد الطلب ' + order.order_number + ' وحجز المنتجات.']
        );
      }
      await audit.recordInTransaction(tx, {
        actorUserId, action: 'order.confirmed', entityType: 'order', entityId: id,
        details: { from: 'NEW', to: 'CONFIRMED', itemCount: items.length }
      });
      return { id, order_number: order.order_number, status: 'CONFIRMED', qr_token: qrToken };
    });
  }


  async function cancelOrder(orderId, actorName = 'الإدارة', reason = 'تم إلغاء الطلب', actorUserId = null, ownerUserId = null) {
    const id = Number(orderId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw Object.assign(new Error('Invalid order id'), { status: 400 });
    }
    return database.transaction(async tx => {
      const ownerId = ownerUserId == null ? null : Number(ownerUserId);
      if (ownerId !== null && (!Number.isSafeInteger(ownerId) || ownerId <= 0)) {
        throw Object.assign(new Error('Invalid customer id'), { status: 400 });
      }
      const order = await tx.one(
        ownerId == null
          ? 'SELECT id, order_number, status, user_id FROM aza_app.orders WHERE id = $1 FOR UPDATE'
          : 'SELECT id, order_number, status, user_id FROM aza_app.orders WHERE id = $1 AND user_id = $2 FOR UPDATE',
        ownerId == null ? [id] : [id, ownerId]
      );
      if (!order) throw Object.assign(new Error('Order not found'), { status: 404 });
      const wasConfirmed = order.status === 'CONFIRMED';
      if (!['NEW', 'CONFIRMED'].includes(order.status)) {
        throw Object.assign(new Error('Order cannot be cancelled in its current state'), { status: 409 });
      }

      if (order.status === 'CONFIRMED') {
        const rows = await tx.many(
          'SELECT product_id, quantity_ordered FROM aza_app.order_items WHERE order_id = $1 ORDER BY product_id FOR UPDATE',
          [id]
        );
        if (!rows.length || rows.some(row => row.product_id == null)) {
          throw Object.assign(new Error('Confirmed order has invalid item data'), { status: 409 });
        }
        const quantities = new Map();
        for (const row of rows) {
          const productId = Number(row.product_id);
          const quantity = Number(row.quantity_ordered);
          if (!Number.isSafeInteger(productId) || !Number.isFinite(quantity) || quantity <= 0) {
            throw Object.assign(new Error('Confirmed order has invalid item data'), { status: 409 });
          }
          quantities.set(productId, (quantities.get(productId) || 0) + quantity);
        }
        const ids = [...quantities.keys()].sort((a, b) => a - b);
        const products = await tx.many(
          'SELECT id, stock, reserved, active FROM aza_app.products WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE',
          [ids]
        );
        const byId = new Map(products.map(product => [Number(product.id), product]));
        for (const [productId, quantity] of quantities) {
          const product = byId.get(productId);
          if (!product || Number(product.reserved) < quantity) {
            throw Object.assign(new Error('Reserved stock is inconsistent; cancellation stopped'), { status: 409, productId });
          }
        }
        for (const [productId, quantity] of quantities) {
          const product = byId.get(productId);
          const reserved = Number(product.reserved) - quantity;
          await tx.query(
            'UPDATE aza_app.products SET reserved = $1, updated_at = NOW() WHERE id = $2',
            [reserved, productId]
          );
          await tx.query(
            "INSERT INTO aza_app.stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,reference_id,note) VALUES ($1,'release',$2,$3,$4,'order',$5,$6)",
            [productId, -quantity, Number(product.stock), reserved, id, 'تحرير مخزون الطلب الملغى']
          );
        }
      }

      await releaseCouponRedemption(tx, id);
      await tx.query(
        "UPDATE aza_app.orders SET status='CANCELLED', updated_at=NOW() WHERE id=$1",
        [id]
      );
      await tx.query(
        "INSERT INTO aza_app.order_events (order_id,status,note,actor_name) VALUES ($1,'CANCELLED',$2,$3)",
        [id, String(reason || 'تم إلغاء الطلب').slice(0, 300), String(actorName || 'الإدارة').slice(0, 120)]
      );
      if (order.user_id) {
        await tx.query(
          "INSERT INTO aza_app.notifications (user_id,order_id,type,title,message) VALUES ($1,$2,'order',$3,$4)",
          [order.user_id, id, 'تم إلغاء طلبك', 'تم إلغاء الطلب ' + order.order_number + '.']
        );
      }
      await audit.recordInTransaction(tx, {
        actorUserId, action: 'order.cancelled', entityType: 'order', entityId: id,
        details: { from: order.status, to: 'CANCELLED', reservationReleased: wasConfirmed }
      });
      return { id, order_number: order.order_number, status: 'CANCELLED', releasedReservation: wasConfirmed };
    });
  }


  async function cancelCustomerOrder(orderId, userId) {
    const ownerId = Number(userId);
    if (!Number.isSafeInteger(ownerId) || ownerId <= 0) {
      throw Object.assign(new Error('Invalid customer id'), { status: 400 });
    }
    return cancelOrder(orderId, 'الزبون', 'تم إلغاء الطلب بطلب الزبون', ownerId, ownerId);
  }


  async function updatePicking(orderId, rows, actorName = 'الإدارة', actorUserId = null) {
    const id = Number(orderId);
    if (!Number.isSafeInteger(id) || id <= 0 || !Array.isArray(rows) || rows.length > 200) {
      throw Object.assign(new Error('Invalid picking input'), { status: 400 });
    }
    const updates = new Map();
    for (const row of rows) {
      const itemId = Number(row.id);
      const actual = Number(row.actual);
      const reason = String(row.missing_reason || '').trim().slice(0, 300);
      if (!Number.isSafeInteger(itemId) || itemId <= 0 || !Number.isFinite(actual) || actual < 0 || actual > 999) {
        throw Object.assign(new Error('Invalid actual quantity'), { status: 400 });
      }
      if (updates.has(itemId)) throw Object.assign(new Error('Duplicate picking item'), { status: 400 });
      updates.set(itemId, { actual: Math.round((actual + Number.EPSILON) * 1000) / 1000, reason });
    }

    return database.transaction(async tx => {
      const order = await tx.one(
        'SELECT id, order_number, status, fulfillment, total, quoted_total, customer_approval_status, user_id, coupon_code, coupon_discount_type, coupon_discount_value, coupon_min_subtotal, coupon_max_discount FROM aza_app.orders WHERE id=$1 FOR UPDATE',
        [id]
      );
      if (!order) throw Object.assign(new Error('Order not found'), { status: 404 });
      if (!['CONFIRMED', 'PREPARING'].includes(order.status) || order.customer_approval_status !== 'not_required') {
        throw Object.assign(new Error('Order is not available for picking'), { status: 409 });
      }

      const items = await tx.many(
        'SELECT id,product_id,name_snapshot,quantity_ordered,quantity_actual,price_snapshot FROM aza_app.order_items WHERE order_id=$1 ORDER BY product_id FOR UPDATE',
        [id]
      );
      if (!items.length || items.some(item => item.product_id == null)) {
        throw Object.assign(new Error('Order has invalid product lines'), { status: 409 });
      }
      const byItemId = new Map(items.map(item => [Number(item.id), item]));
      for (const itemId of updates.keys()) {
        if (!byItemId.has(itemId)) throw Object.assign(new Error('Picking item does not belong to this order'), { status: 404 });
      }

      const changes = [];
      const productDeltas = new Map();
      for (const item of items) {
        const update = updates.get(Number(item.id));
        if (!update) continue;
        if (update.actual > Number(item.quantity_ordered)) {
          throw Object.assign(new Error('Actual quantity cannot exceed ordered quantity'), { status: 400 });
        }
        if (update.actual < Number(item.quantity_ordered) && !update.reason) {
          throw Object.assign(new Error('A reason is required for missing quantity'), { status: 400 });
        }
        const delta = update.actual - Number(item.quantity_actual);
        productDeltas.set(Number(item.product_id), (productDeltas.get(Number(item.product_id)) || 0) + delta);
        changes.push({ item, ...update, delta });
      }

      const productIds = [...productDeltas.keys()].sort((a, b) => a - b);
      const products = productIds.length
        ? await tx.many('SELECT id,stock,reserved FROM aza_app.products WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE', [productIds])
        : [];
      const productById = new Map(products.map(product => [Number(product.id), product]));
      for (const [productId, delta] of productDeltas) {
        const product = productById.get(productId);
        if (!product) throw Object.assign(new Error('Picking product no longer exists'), { status: 409, productId });
        if (delta > 0 && Number(product.stock) - Number(product.reserved) < delta) {
          throw Object.assign(new Error('Insufficient stock for additional picked quantity'), { status: 409, productId });
        }
        if (delta < 0 && Number(product.reserved) < Math.abs(delta)) {
          throw Object.assign(new Error('Reserved stock is inconsistent'), { status: 409, productId });
        }
      }

      for (const [productId, delta] of productDeltas) {
        if (!delta) continue;
        const product = productById.get(productId);
        const reserved = Number(product.reserved) + delta;
        await tx.query('UPDATE aza_app.products SET reserved=$1,updated_at=NOW() WHERE id=$2', [reserved, productId]);
        await tx.query(
          "INSERT INTO aza_app.stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,reference_id,note) VALUES ($1,$2,$3,$4,$5,'order_picking',$6,$7)",
          [productId, delta > 0 ? 'reservation' : 'release', delta, Number(product.stock), reserved, id,
            delta > 0 ? 'حجز كمية إضافية بعد التحضير' : 'تحرير كمية غير متوفرة بعد التحضير']
        );
      }
      for (const change of changes) {
        await tx.query(
          'UPDATE aza_app.order_items SET quantity_actual=$1,reviewed=TRUE,collected=$2,missing_reason=$3 WHERE id=$4 AND order_id=$5',
          [change.actual, change.actual === Number(change.item.quantity_ordered), change.reason, change.item.id, id]
        );
      }

      const updatedItems = items.map(item => {
        const change = changes.find(row => Number(row.item.id) === Number(item.id));
        return change ? { ...item, quantity_actual: change.actual } : item;
      });
      const subtotal = round(updatedItems.reduce((sum, item) => sum + Number(item.price_snapshot) * Number(item.quantity_actual), 0));
      const deliveryFee = order.fulfillment === 'delivery' ? Math.ceil(subtotal / 600) * 10 : 0;
      const discount = order.coupon_code ? couponDiscount({
        discount_type: order.coupon_discount_type, discount_value: order.coupon_discount_value,
        min_subtotal: order.coupon_min_subtotal, max_discount: order.coupon_max_discount
      }, subtotal) : 0;
      const total = round(subtotal - discount + deliveryFee);
      const quoted = Number(order.quoted_total || order.total);
      const needsApproval = Math.abs(total - quoted) > 0.009;
      await tx.query(
        "UPDATE aza_app.orders SET products_subtotal=$1,delivery_fee=$2,discount_amount=$3,total=$4,customer_approval_status=$5,customer_approved_at=NULL,status='PREPARING',updated_at=NOW() WHERE id=$6",
        [subtotal, deliveryFee, discount, total, needsApproval ? 'pending' : 'not_required', id]
      );
      if (order.coupon_code) {
        await tx.query("UPDATE aza_app.coupon_redemptions SET discount_amount=$1 WHERE order_id=$2 AND status='active'", [discount, id]);
      }
      const note = needsApproval
        ? 'تغير المبلغ بعد الوزن: المبلغ التقديري ' + quoted + ' درهم، والمبلغ النهائي ' + total + ' درهم. في انتظار موافقة الزبون.'
        : 'تم تحديث الكميات الفعلية بعد التحضير.';
      await tx.query(
        'INSERT INTO aza_app.order_events (order_id,status,note,actor_name) VALUES ($1,\'PREPARING\',$2,$3)',
        [id, note, String(actorName || 'الإدارة').slice(0, 120)]
      );
      if (needsApproval && order.user_id) {
        await tx.query(
          "INSERT INTO aza_app.notifications (user_id,order_id,type,title,message) VALUES ($1,$2,'order',$3,$4)",
          [order.user_id, id, 'موافقتك مطلوبة على المبلغ النهائي', 'تغير مبلغ طلبك إلى ' + total + ' درهم بعد الوزن. راجع الطلب للموافقة أو الرفض.']
        );
      }
      await audit.recordInTransaction(tx, {
        actorUserId, action: 'order.picking_updated', entityType: 'order', entityId: id,
        details: { total, quotedTotal: quoted, customerApprovalStatus: needsApproval ? 'pending' : 'not_required', changedItems: changes.length }
      });
      return { id, order_number: order.order_number, status: 'PREPARING', total, quoted_total: quoted, customer_approval_status: needsApproval ? 'pending' : 'not_required' };
    });
  }

  async function respondToFinalPrice(orderId, userId, approved) {
    const id = Number(orderId);
    const ownerId = Number(userId);
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(ownerId) || ownerId <= 0 || typeof approved !== 'boolean') {
      throw Object.assign(new Error('Invalid final price response'), { status: 400 });
    }
    return database.transaction(async tx => {
      const order = await tx.one(
        'SELECT id,order_number,status,user_id,total,customer_approval_status FROM aza_app.orders WHERE id=$1 AND user_id=$2 FOR UPDATE',
        [id, ownerId]
      );
      if (!order) throw Object.assign(new Error('Order not found'), { status: 404 });
      if (order.customer_approval_status !== 'pending' || !['CONFIRMED', 'PREPARING'].includes(order.status)) {
        throw Object.assign(new Error('No pending final price approval'), { status: 409 });
      }

      if (!approved) {
        const items = await tx.many(
          'SELECT product_id,quantity_actual FROM aza_app.order_items WHERE order_id=$1 ORDER BY product_id FOR UPDATE',
          [id]
        );
        if (items.some(item => item.product_id == null || !Number.isFinite(Number(item.quantity_actual)) || Number(item.quantity_actual) < 0)) {
          throw Object.assign(new Error('Order reservation data is invalid'), { status: 409 });
        }
        const quantities = new Map();
        for (const item of items) quantities.set(Number(item.product_id), (quantities.get(Number(item.product_id)) || 0) + Number(item.quantity_actual));
        const productIds = [...quantities.keys()].sort((a, b) => a - b);
        const products = productIds.length
          ? await tx.many('SELECT id,stock,reserved FROM aza_app.products WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE', [productIds])
          : [];
        const byId = new Map(products.map(product => [Number(product.id), product]));
        for (const [productId, quantity] of quantities) {
          const product = byId.get(productId);
          if (!product || Number(product.reserved) < quantity) {
            throw Object.assign(new Error('Reserved stock is inconsistent; cancellation stopped'), { status: 409, productId });
          }
        }
        for (const [productId, quantity] of quantities) {
          if (!quantity) continue;
          const product = byId.get(productId);
          const reserved = Number(product.reserved) - quantity;
          await tx.query('UPDATE aza_app.products SET reserved=$1,updated_at=NOW() WHERE id=$2', [reserved, productId]);
          await tx.query(
            "INSERT INTO aza_app.stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,reference_id,note) VALUES ($1,'release',$2,$3,$4,'order_final_price',$5,$6)",
            [productId, -quantity, Number(product.stock), reserved, id, 'تحرير الحجز بعد رفض الثمن النهائي']
          );
        }
      }

      if (!approved) await releaseCouponRedemption(tx, id);
      const status = approved ? order.status : 'CANCELLED';
      const approval = approved ? 'approved' : 'rejected';
      await tx.query(
        'UPDATE aza_app.orders SET status=$1,customer_approval_status=$2,customer_approved_at=$3,updated_at=NOW() WHERE id=$4',
        [status, approval, approved ? new Date().toISOString() : null, id]
      );
      const note = approved ? 'وافق الزبون على المبلغ النهائي.' : 'رفض الزبون المبلغ النهائي وتم إلغاء الطلب.';
      await tx.query(
        'INSERT INTO aza_app.order_events (order_id,status,note,actor_name) VALUES ($1,$2,$3,$4)',
        [id, status, note, 'الزبون']
      );
      await tx.query(
        "INSERT INTO aza_app.notifications (user_id,order_id,type,title,message) VALUES ($1,$2,'order',$3,$4)",
        [ownerId, id, approved ? 'تمت الموافقة على المبلغ النهائي' : 'تم إلغاء الطلب', note]
      );
      await tx.query(
        `INSERT INTO aza_app.notifications (user_id,order_id,type,title,message)
         SELECT u.id,$1,'order',$2,$3 FROM aza_app.users u
         WHERE u.active=TRUE AND (u.role='admin' OR (u.role='staff' AND u.permissions @> ARRAY['orders']::text[]))`,
        [id, approved ? 'الزبون وافق على الثمن النهائي' : 'الزبون رفض الثمن النهائي', 'تم اتخاذ قرار بخصوص المبلغ النهائي للطلب ' + order.order_number + '.']
      );
      await audit.recordInTransaction(tx, {
        actorUserId: ownerId, action: approved ? 'order.final_price_approved' : 'order.final_price_rejected',
        entityType: 'order', entityId: id, details: { status, total: Number(order.total) }
      });
      return { id, order_number: order.order_number, status, customer_approval_status: approval, approved };
    });
  }


  async function advanceOrder(orderId, actorName = 'الإدارة', actorUserId = null) {
    const id = Number(orderId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw Object.assign(new Error('Invalid order id'), { status: 400 });
    }
    return database.transaction(async tx => {
      const order = await tx.one(
        'SELECT id, order_number, status, fulfillment, customer_approval_status, user_id FROM aza_app.orders WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (!order) throw Object.assign(new Error('Order not found'), { status: 404 });

      const nextByCurrent = {
        CONFIRMED: 'PREPARING',
        PREPARING: order.fulfillment === 'delivery' ? 'OUT_FOR_DELIVERY' : 'READY_FOR_PICKUP',
        READY_FOR_PICKUP: 'DELIVERED',
        OUT_FOR_DELIVERY: 'DELIVERED'
      };
      const nextStatus = nextByCurrent[order.status];
      if (!nextStatus) {
        throw Object.assign(new Error('Order cannot advance in its current state'), { status: 409 });
      }
      if (['pending', 'rejected'].includes(order.customer_approval_status)) {
        throw Object.assign(new Error('Customer approval is required before continuing'), { status: 409 });
      }

      if (nextStatus === 'DELIVERED') {
        const rows = await tx.many(
          'SELECT product_id, quantity_ordered, quantity_actual FROM aza_app.order_items WHERE order_id = $1 ORDER BY product_id FOR UPDATE',
          [id]
        );
        if (!rows.length || rows.some(row => row.product_id == null)) {
          throw Object.assign(new Error('Order has invalid item data'), { status: 409 });
        }
        const quantities = new Map();
        for (const row of rows) {
          const productId = Number(row.product_id);
          const ordered = Number(row.quantity_ordered);
          const actual = Number(row.quantity_actual) > 0 ? Number(row.quantity_actual) : ordered;
          if (!Number.isSafeInteger(productId) || !Number.isFinite(ordered) || ordered <= 0 ||
              !Number.isFinite(actual) || actual <= 0) {
            throw Object.assign(new Error('Order quantities are invalid'), { status: 409 });
          }
          const current = quantities.get(productId) || { ordered: 0, actual: 0 };
          current.ordered += ordered;
          current.actual += actual;
          quantities.set(productId, current);
        }
        const ids = [...quantities.keys()].sort((a, b) => a - b);
        const products = await tx.many(
          'SELECT id, stock, reserved FROM aza_app.products WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE',
          [ids]
        );
        const byId = new Map(products.map(product => [Number(product.id), product]));
        for (const [productId, quantity] of quantities) {
          const product = byId.get(productId);
          const stock = product ? Number(product.stock) : 0;
          const reserved = product ? Number(product.reserved) : 0;
          const extraNeeded = Math.max(0, quantity.actual - quantity.ordered);
          if (!product || reserved < quantity.actual || stock - reserved < extraNeeded || stock < quantity.actual) {
            throw Object.assign(new Error('Reserved or available stock is insufficient to complete order'), { status: 409, productId });
          }
        }
        for (const [productId, quantity] of quantities) {
          const product = byId.get(productId);
          const stock = Number(product.stock) - quantity.actual;
          const reserved = Number(product.reserved) - quantity.actual;
          await tx.query(
            'UPDATE aza_app.products SET stock = $1, reserved = $2, updated_at = NOW() WHERE id = $3',
            [stock, reserved, productId]
          );
          await tx.query(
            "INSERT INTO aza_app.stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,reference_id,note) VALUES ($1,'sale',$2,$3,$4,'order',$5,$6)",
            [productId, -quantity.actual, stock, reserved, id, 'خصم مخزون الطلب المسلم']
          );
        }
      }

      await tx.query(
        'UPDATE aza_app.orders SET status=$1, delivered_at=CASE WHEN $1=\'DELIVERED\' THEN NOW() ELSE delivered_at END, updated_at=NOW() WHERE id=$2',
        [nextStatus, id]
      );
      await tx.query(
        'INSERT INTO aza_app.order_events (order_id,status,note,actor_name) VALUES ($1,$2,$3,$4)',
        [id, nextStatus, nextStatus === 'DELIVERED' ? 'تم تسليم الطلب وخصم المخزون' : 'تم تحديث مرحلة الطلب', String(actorName || 'الإدارة').slice(0, 120)]
      );
      if (order.user_id) {
        const statusLabels = {
          PREPARING: 'بدأ تحضير طلبك',
          READY_FOR_PICKUP: 'طلبك واجد للاستلام من المتجر',
          OUT_FOR_DELIVERY: 'طلبك خرج للتوصيل',
          DELIVERED: 'تم تسليم طلبك بنجاح'
        };
        await tx.query(
          "INSERT INTO aza_app.notifications (user_id,order_id,type,title,message) VALUES ($1,$2,'order',$3,$4)",
          [order.user_id, id, statusLabels[nextStatus] || 'تحديث حالة الطلب', 'تم تحديث حالة الطلب ' + order.order_number + ' إلى ' + nextStatus + '.']
        );
      }
      await audit.recordInTransaction(tx, {
        actorUserId, action: 'order.status_changed', entityType: 'order', entityId: id,
        details: { from: order.status, to: nextStatus }
      });
      return { id, order_number: order.order_number, status: nextStatus };
    });
  }

  return Object.freeze({ createOrder, validateCoupon, listAdminOrders, getAdminOrder, listCustomerOrders, getCustomerOrder, getOrderForTracking, confirmOrder, cancelOrder, cancelCustomerOrder, updatePicking, respondToFinalPrice, advanceOrder });
}

module.exports = { createOrdersRepository };
