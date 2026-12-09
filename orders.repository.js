'use strict';

/**
 * Atomic order creation for the isolated PostgreSQL schema.
 * Pricing and product snapshots are read from the database, never from the
 * browser. Stock is rechecked and reserved during order confirmation.
 */
function createOrdersRepository(database) {
  if (!database || typeof database.transaction !== 'function') {
    throw new TypeError('A transactional PostgreSQL database adapter is required');
  }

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
      combined.set(productId, (combined.get(productId) || 0) + quantity);
    }
    return [...combined.entries()].sort((a, b) => a[0] - b[0])
      .map(([productId, quantity]) => ({ productId, quantity: Math.round((quantity + Number.EPSILON) * 1000) / 1000 }));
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
        snapshots.push({
          ...item,
          name: product.name_ar,
          unit: product.unit,
          price: Number(product.selling_price),
          cost: Number(product.purchase_price)
        });
      }

      const subtotal = round(snapshots.reduce((sum, item) => sum + item.price * item.quantity, 0));
      const deliveryFee = fulfillment === 'delivery' ? Math.ceil(subtotal / 600) * 10 : 0;
      const total = round(subtotal + deliveryFee);
      const order = await tx.one(
        `INSERT INTO aza_app.orders
         (order_number,user_id,customer_name,phone,address,fulfillment,status,
          products_subtotal,delivery_fee,total,quoted_total,notes)
         VALUES ($1,$2,$3,$4,$5,$6,'NEW',$7,$8,$9,$9,$10)
         RETURNING id, order_number, status, products_subtotal, delivery_fee, total, quoted_total`,
        [orderNumber, input.userId ?? input.user_id ?? null, customerName, phone, address,
          fulfillment, subtotal, deliveryFee, total, String(input.notes || '').slice(0, 1000)]
      );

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
      return { ...order, subtotal, delivery_fee: deliveryFee };
    });
  }

  return Object.freeze({ createOrder });
}

module.exports = { createOrdersRepository };
