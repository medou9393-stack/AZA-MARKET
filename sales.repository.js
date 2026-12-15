'use strict';

const crypto = require('node:crypto');
const { createAuditRepository } = require('./audit.repository');

/** PostgreSQL POS sales and returns for the isolated aza_app schema. */
function createSalesRepository(database) {
  if (!database || typeof database.transaction !== 'function' ||
      typeof database.one !== 'function' || typeof database.many !== 'function') {
    throw new TypeError('A transactional PostgreSQL database adapter is required');
  }
  const audit = createAuditRepository(database);
  const fail = (message, status = 400) => Object.assign(new Error(message), { status });
  const round = (value, places = 2) => {
    const factor = 10 ** places;
    return Math.round((Number(value) + Number.EPSILON) * factor) / factor;
  };
  function id(value, label) {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n <= 0) throw fail('Invalid ' + label);
    return n;
  }
  function cleanItems(items) {
    if (!Array.isArray(items) || !items.length) throw fail('At least one sale item is required');
    const combined = new Map();
    for (const row of items) {
      const productId = id(row.productId ?? row.product_id, 'product id');
      const quantity = Number(row.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 999999) throw fail('Invalid sale quantity');
      const roundedQuantity = round(quantity, 3);
      if (roundedQuantity <= 0) throw fail('Sale quantity is below the supported precision');
      const next = round((combined.get(productId) || 0) + roundedQuantity, 3);
      if (next > 999999) throw fail('Combined sale quantity is too large');
      combined.set(productId, next);
    }
    return [...combined.entries()].sort((a, b) => a[0] - b[0])
      .map(([productId, quantity]) => ({ productId, quantity }));
  }

  async function createSale(input = {}) {
    const items = cleanItems(input.items);
    const discountInput = Number(input.discount || 0);
    const paidInput = Number(input.paid);
    if (!Number.isFinite(discountInput) || discountInput < 0) throw fail('Invalid sale discount');
    if (!Number.isFinite(paidInput) || paidInput < 0) throw fail('Invalid paid amount');
    const paymentMethod = String(input.paymentMethod || input.payment_method || 'cash').trim().toLowerCase();
    if (!['cash','card','bank','other'].includes(paymentMethod)) throw fail('Invalid sale payment method');
    const receiptNumber = String(input.receiptNumber ?? input.receipt_number ?? '').trim();
    if (!receiptNumber || receiptNumber.length > 80) throw fail('A valid receipt number is required');
    const customerId = input.customerId == null && input.customer_id == null
      ? null : id(input.customerId ?? input.customer_id, 'customer id');
    const rawKey = input.idempotencyKey ?? input.idempotency_key;
    const idempotencyKey = rawKey == null || rawKey === '' ? null : String(rawKey).trim().toLowerCase();
    if (idempotencyKey && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(idempotencyKey)) {
      throw fail('Invalid POS idempotency key');
    }
    const idempotencyPayloadHash = idempotencyKey ? crypto.createHash('sha256').update(JSON.stringify({
      items, discount: round(discountInput), paid: round(paidInput), paymentMethod, customerId,
      actorUserId: input.actorUserId ?? input.actor_user_id ?? null
    })).digest('hex') : null;

    return database.transaction(async tx => {
      if (idempotencyKey) {
        // Serialize concurrent requests using the same key before checking the
        // unique row, so the second request can replay rather than race INSERT.
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [idempotencyKey]);
        const previous = await tx.one(
          'SELECT id,receipt_number,total,change_amount,idempotency_payload_hash FROM aza_app.sales WHERE idempotency_key=$1 FOR UPDATE',
          [idempotencyKey]
        );
        if (previous) {
          if (previous.idempotency_payload_hash !== idempotencyPayloadHash) throw fail('POS idempotency key was reused with a different sale payload', 409);
          return { ...previous, change: Number(previous.change_amount), replayed: true };
        }
      }
      const cashSessionId = Number(input.cashSessionId);
      if (!Number.isSafeInteger(cashSessionId) || cashSessionId <= 0) throw fail('An open cash shift is required for POS sales and returns', 409);
      const cashSession = await tx.one("SELECT id FROM aza_app.cash_sessions WHERE id=$1 AND status='open' FOR UPDATE", [cashSessionId]);
      if (!cashSession) throw fail('Cash shift is not open', 409);
      if (customerId !== null) {
        const customer = await tx.one("SELECT id FROM aza_app.users WHERE id=$1 AND role='customer' AND active=TRUE FOR UPDATE", [customerId]);
        if (!customer) throw fail('Customer is unavailable', 404);
      }
      const ids = items.map(item => item.productId);
      const products = await tx.many(
        'SELECT id,name_ar,unit,stock,reserved,selling_price,purchase_price,active FROM aza_app.products WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE',
        [ids]
      );
      const byId = new Map(products.map(product => [Number(product.id), product]));
      let subtotal = 0;
      let costTotal = 0;
      for (const item of items) {
        const product = byId.get(item.productId);
        if (!product || product.active !== true) throw fail('A sale product is unavailable', 404);
        if (Number(product.stock) - Number(product.reserved) < item.quantity) throw fail('Insufficient available stock for ' + product.name_ar, 409);
        subtotal += item.quantity * Number(product.selling_price);
        costTotal += item.quantity * Number(product.purchase_price);
      }
      subtotal = round(subtotal);
      const discount = round(discountInput);
      if (discount > subtotal) throw fail('Discount cannot exceed subtotal');
      const total = round(subtotal - discount);
      const paid = round(paidInput);
      if (paid < total) throw fail('Paid amount is less than sale total');
      const sale = await tx.one(
        "INSERT INTO aza_app.sales (receipt_number,customer_id,subtotal,discount,total,paid,change_amount,cost_total,gross_profit,payment_method,idempotency_key,idempotency_payload_hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id,receipt_number,customer_id,subtotal,discount,total,paid,change_amount,cost_total,gross_profit,payment_method,status,created_at",
        [receiptNumber, customerId, subtotal, discount, total, paid, round(paid - total), round(costTotal), round(total - costTotal), paymentMethod, idempotencyKey, idempotencyPayloadHash]
      );
      for (const item of items) {
        const product = byId.get(item.productId);
        await tx.query(
          'INSERT INTO aza_app.sale_items (sale_id,product_id,name_snapshot,unit_snapshot,quantity,unit_price,unit_cost,line_total,line_cost) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [sale.id, item.productId, product.name_ar, product.unit, item.quantity, Number(product.selling_price), Number(product.purchase_price), round(item.quantity * Number(product.selling_price)), round(item.quantity * Number(product.purchase_price))]
        );
        const stockAfter = round(Number(product.stock) - item.quantity, 3);
        await tx.query('UPDATE aza_app.products SET stock=$1,updated_at=NOW() WHERE id=$2', [stockAfter, item.productId]);
        await tx.query(
          "INSERT INTO aza_app.stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,reference_id,note) VALUES ($1,'sale',$2,$3,$4,'sale',$5,$6)",
          [item.productId, -item.quantity, stockAfter, Number(product.reserved), sale.id, 'بيع عبر نقطة البيع ' + receiptNumber]
        );
      }
      await audit.recordInTransaction(tx, {
        actorUserId: input.actorUserId ?? input.actor_user_id ?? null,
        action: 'sale.created', entityType: 'sale', entityId: sale.id,
        details: { receiptNumber, subtotal, discount, total, paid, itemCount: items.length }
      });
      return { ...sale, items, replayed: false };
    });
  }

  async function returnSale(saleId, productId, quantity, input = {}) {
    const saleKey = id(saleId, 'sale id');
    const productKey = id(productId, 'product id');
    const rawQuantity = Number(quantity);
    if (!Number.isFinite(rawQuantity) || rawQuantity <= 0 || rawQuantity > 999999) throw fail('Invalid return quantity');
    const qty = round(rawQuantity, 3);
    if (qty <= 0) throw fail('Return quantity is below the supported precision');
    const restock = input.restock !== false;
    const refundMethod = String(input.refundMethod || input.refund_method || 'unknown').trim().toLowerCase();
    if (!['cash','card','bank','other','unknown'].includes(refundMethod)) throw fail('Invalid refund method');
    const reason = String(input.reason || '').trim().slice(0, 300);
    return database.transaction(async tx => {
      const cashSessionId = Number(input.cashSessionId);
      if (!Number.isSafeInteger(cashSessionId) || cashSessionId <= 0) throw fail('An open cash shift is required for POS sales and returns', 409);
      const cashSession = await tx.one("SELECT id FROM aza_app.cash_sessions WHERE id=$1 AND status='open' FOR UPDATE", [cashSessionId]);
      if (!cashSession) throw fail('Cash shift is not open', 409);
      const sale = await tx.one('SELECT id,receipt_number,subtotal,discount,delivery_fee,total,status FROM aza_app.sales WHERE id=$1 FOR UPDATE', [saleKey]);
      if (!sale) throw fail('Sale not found', 404);
      if (!['completed', 'partial_return'].includes(sale.status)) throw fail('Sale cannot be returned in its current state', 409);
      const item = await tx.one(
        'SELECT id,product_id,quantity,unit_price,unit_cost FROM aza_app.sale_items WHERE sale_id=$1 AND product_id=$2 FOR UPDATE',
        [saleKey, productKey]
      );
      if (!item) throw fail('Sale item not found', 404);
      const already = await tx.one(
        'SELECT COALESCE(SUM(quantity),0) AS quantity,COALESCE(SUM(amount),0) AS amount FROM aza_app.sale_returns WHERE sale_id=$1 AND product_id=$2',
        [saleKey, productKey]
      );
      if (round(Number(already.quantity) + qty, 3) > Number(item.quantity)) throw fail('Return quantity exceeds the quantity sold', 409);
      const productTotal = Number(sale.total) - Number(sale.delivery_fee || 0);
      const discountFactor = Number(sale.subtotal) > 0 ? productTotal / Number(sale.subtotal) : 1;
      const cumulativeRefund = round(Number(item.unit_price) * (Number(already.quantity) + qty) * discountFactor);
      const amount = round(Math.max(0, cumulativeRefund - Number(already.amount || 0)));
      const costAmount = round(Number(item.unit_cost) * qty);
      const returned = await tx.one(
        'INSERT INTO aza_app.sale_returns (sale_id,product_id,quantity,amount,cost_amount,restock,refund_method,reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,sale_id,product_id,quantity,amount,cost_amount,restock,refund_method,reason,created_at',
        [saleKey, productKey, qty, amount, costAmount, restock, refundMethod, reason]
      );
      if (restock) {
        const product = await tx.one('SELECT id,stock,reserved FROM aza_app.products WHERE id=$1 FOR UPDATE', [productKey]);
        if (!product) throw fail('Product no longer exists', 409);
        const stockAfter = round(Number(product.stock) + qty, 3);
        await tx.query('UPDATE aza_app.products SET stock=$1,updated_at=NOW() WHERE id=$2', [stockAfter, productKey]);
        await tx.query(
          "INSERT INTO aza_app.stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,reference_id,note) VALUES ($1,'return',$2,$3,$4,'sale_return',$5,$6)",
          [productKey, qty, stockAfter, Number(product.reserved), returned.id, reason || 'إرجاع بيع']
        );
      }
      const remaining = await tx.one(
        'SELECT COUNT(*) FILTER (WHERE COALESCE(r.quantity,0) < i.quantity) AS items_remaining FROM aza_app.sale_items i LEFT JOIN (SELECT product_id,SUM(quantity) AS quantity FROM aza_app.sale_returns WHERE sale_id=$1 GROUP BY product_id) r ON r.product_id=i.product_id WHERE i.sale_id=$1',
        [saleKey]
      );
      const status = Number(remaining.items_remaining) === 0 ? 'returned' : 'partial_return';
      await tx.query('UPDATE aza_app.sales SET status=$1 WHERE id=$2', [status, saleKey]);
      await audit.recordInTransaction(tx, {
        actorUserId: input.actorUserId ?? input.actor_user_id ?? null,
        action: 'sale.returned', entityType: 'sale_return', entityId: returned.id,
        details: { saleId: saleKey, productId: productKey, quantity: qty, amount, restock, refundMethod, status }
      });
      return { ...returned, status };
    });
  }

  async function getSale(saleId) {
    const saleKey = id(saleId, 'sale id');
    const sale = await database.one(
      'SELECT s.id,s.receipt_number,s.order_id,s.customer_id,u.name AS customer_name,u.phone AS customer_phone,s.subtotal,s.discount,s.delivery_fee,s.total,s.paid,s.change_amount,s.cost_total,s.gross_profit,s.payment_method,s.status,s.created_at FROM aza_app.sales s LEFT JOIN aza_app.users u ON u.id=s.customer_id WHERE s.id=$1',
      [saleKey]
    );
    if (!sale) return null;
    const items = await database.many(
      'SELECT id,sale_id,product_id,name_snapshot,unit_snapshot,quantity,unit_price,unit_cost,line_total,line_cost FROM aza_app.sale_items WHERE sale_id=$1 ORDER BY id',
      [saleKey]
    );
    const returns = await database.many(
      'SELECT id,sale_id,product_id,quantity,amount,cost_amount,restock,refund_method,reason,created_at FROM aza_app.sale_returns WHERE sale_id=$1 ORDER BY id',
      [saleKey]
    );
    return { ...sale, items, returns };
  }

  async function listSales({ from = null, to = null, status = null, limit = 100 } = {}) {
    const validDate = value => {
      if (value == null || value === '') return null;
      const s = String(value);
      const d = new Date(s + 'T00:00:00Z');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw fail('Invalid sale date');
      return s;
    };
    const start = validDate(from), end = validDate(to);
    if (start && end && start > end) throw fail('Start date must not be after end date');
    if (status != null && !['completed', 'partial_return', 'returned'].includes(status)) throw fail('Invalid sale status');
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 100)));
    return database.many(
      'SELECT id,receipt_number,customer_id,subtotal,discount,total,paid,change_amount,gross_profit,payment_method,status,created_at FROM aza_app.sales WHERE ($1::date IS NULL OR created_at >= $1::date) AND ($2::date IS NULL OR created_at < ($2::date + INTERVAL \'1 day\')) AND ($3::text IS NULL OR status=$3) ORDER BY created_at DESC,id DESC LIMIT $4',
      [start, end, status, safeLimit]
    );
  }

  return Object.freeze({ createSale, returnSale, getSale, listSales });
}

module.exports = { createSalesRepository };
