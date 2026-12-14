'use strict';

const { createAuditRepository } = require('./audit.repository');

/**
 * Transactional stock operations for the isolated aza_app PostgreSQL schema.
 * All stock-changing operations lock product rows and write an audit movement
 * in the same transaction. This repository is not wired into live routes yet.
 */
function createInventoryRepository(database) {
  if (!database || typeof database.transaction !== 'function' || typeof database.one !== 'function' || typeof database.many !== 'function') {
    throw new TypeError('A transactional PostgreSQL database adapter is required');
  }

  const audit = createAuditRepository(database);

  function normalizeItems(items) {
    if (!Array.isArray(items) || items.length === 0) throw new TypeError('At least one stock item is required');
    const combined = new Map();
    for (const item of items) {
      const id = Number(item.productId ?? item.product_id);
      const quantity = Number(item.quantity);
      if (!Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(quantity) || quantity <= 0 || quantity > 999999) {
        throw Object.assign(new Error('Invalid product or stock quantity'), { status: 400 });
      }
      const rounded = Math.round((quantity + Number.EPSILON) * 1000) / 1000;
      if (rounded <= 0) throw Object.assign(new Error('Stock quantity is below the supported precision'), { status: 400 });
      const total = Math.round(((combined.get(id) || 0) + rounded + Number.EPSILON) * 1000) / 1000;
      if (total > 999999) throw Object.assign(new Error('Combined stock quantity is too large'), { status: 400 });
      combined.set(id, total);
    }
    return [...combined.entries()].sort((a, b) => a[0] - b[0]).map(([productId, quantity]) => ({ productId, quantity }));
  }

  
  async function listMovements({ productId = null, limit = 100 } = {}) {
    const key = productId == null || productId === '' ? null : Number(productId);
    if (key !== null && (!Number.isSafeInteger(key) || key <= 0)) {
      throw Object.assign(new Error('Invalid product id'), { status: 400 });
    }
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 100)));
    return database.many(
      'SELECT m.id,m.product_id,p.name_ar,p.sku,m.type,m.quantity,m.stock_after,m.reserved_after,m.reference_type,m.reference_id,m.note,m.created_at FROM aza_app.stock_movements m LEFT JOIN aza_app.products p ON p.id=m.product_id WHERE ($1::bigint IS NULL OR m.product_id=$1) ORDER BY m.created_at DESC,m.id DESC LIMIT $2',
      [key, safeLimit]
    );
  }

// Products without a movement snapshot are reported as untracked, never assumed reconciled.
async function reconcileStockLevels({ limit = 1000, includeMatched = false } = {}) {
    const safeLimit = Math.max(1, Math.min(5000, Math.trunc(Number(limit) || 1000)));
    const rows = await database.many(
      `SELECT p.id,p.sku,p.name_ar,p.stock,p.reserved,
              latest.stock_after AS movement_stock_after,
              latest.reserved_after AS movement_reserved_after,
              latest.id AS movement_id,latest.type AS movement_type,
              latest.created_at AS movement_created_at
       FROM aza_app.products p
       LEFT JOIN LATERAL (
         SELECT m.id,m.stock_after,m.reserved_after,m.type,m.created_at
         FROM aza_app.stock_movements m
         WHERE m.product_id=p.id
         ORDER BY m.id DESC
         LIMIT 1
       ) latest ON TRUE
       ORDER BY p.id
       LIMIT $1`,
      [safeLimit]
    );
    const items = rows.map(row => {
      const hasSnapshot = row.movement_id != null &&
        row.movement_stock_after != null && row.movement_reserved_after != null;
      const stock = Number(row.stock);
      const reserved = Number(row.reserved);
      const movementStock = hasSnapshot ? Number(row.movement_stock_after) : null;
      const movementReserved = hasSnapshot ? Number(row.movement_reserved_after) : null;
      const matches = hasSnapshot &&
        Math.abs(stock - movementStock) < 0.0005 &&
        Math.abs(reserved - movementReserved) < 0.0005;
      return {
        productId: Number(row.id), sku: row.sku, name: row.name_ar,
        status: !hasSnapshot ? 'untracked' : matches ? 'matched' : 'mismatch',
        stock, reserved, movementStock, movementReserved,
        movementId: row.movement_id == null ? null : Number(row.movement_id),
        movementType: row.movement_type ?? null,
        movementCreatedAt: row.movement_created_at ?? null
      };
    });
    const mismatched = items.filter(item => item.status === 'mismatch');
    const untracked = items.filter(item => item.status === 'untracked');
    const matched = items.filter(item => item.status === 'matched');
    return {
      checked: items.length, matched: matched.length,
      mismatched: mismatched.length, untracked: untracked.length,
      items: includeMatched ? items : items.filter(item => item.status !== 'matched')
    };
  }

async function listStockLevels({ lowStockOnly = false, limit = 500 } = {}) {
    const safeLimit = Math.max(1, Math.min(1000, Math.trunc(Number(limit) || 500)));
    return database.many(
      'SELECT id, sku, name_ar, barcode, unit, stock, reserved, low_stock_threshold, (stock - reserved) AS available, (stock - reserved <= low_stock_threshold) AS low_stock FROM aza_app.products WHERE active = TRUE AND ($1::boolean = FALSE OR stock - reserved <= low_stock_threshold) ORDER BY (stock - reserved <= low_stock_threshold) DESC, name_ar, id LIMIT $2',
      [lowStockOnly === true, safeLimit]
    );
  }

  async function adjustStockCount(productId, countedStock, { note, actorUserId = null } = {}) {
    const id = Number(productId);
    const counted = Number(countedStock);
    const reason = String(note || '').trim().slice(0, 300);
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(counted) || counted < 0 || counted > 999999 || Math.abs(counted * 1000 - Math.round(counted * 1000)) > 1e-7) {
      throw Object.assign(new Error('Invalid product or counted stock quantity'), { status: 400 });
    }
    if (reason.length < 3) throw Object.assign(new Error('A reason is required for stock adjustment'), { status: 400 });
    return database.transaction(async tx => {
      const rows = await tx.many(
        'SELECT id, stock, reserved, active, low_stock_threshold, name_ar FROM aza_app.products WHERE id = $1 FOR UPDATE',
        [id]
      );
      const product = rows[0];
      if (!product || product.active !== true) throw Object.assign(new Error('Product is unavailable'), { status: 404 });
      const stock = Number(product.stock), reserved = Number(product.reserved);
      if (!Number.isFinite(stock) || !Number.isFinite(reserved) || reserved < 0 || stock < reserved) {
        throw Object.assign(new Error('Stock data is inconsistent'), { status: 409 });
      }
      if (counted < reserved) {
        throw Object.assign(new Error('Counted stock cannot be lower than stock reserved for orders'), { status: 409, reserved });
      }
      const delta = Math.round((counted - stock + Number.EPSILON) * 1000) / 1000;
      if (delta === 0) return { productId: id, stock, reserved, available: stock - reserved, changed: false };
      await tx.query('UPDATE aza_app.products SET stock = $1, updated_at = NOW() WHERE id = $2', [counted, id]);
      await writeMovement(tx, id, 'adjustment', delta, counted, reserved, 'stocktake', null, reason);
      const threshold = Number(product.low_stock_threshold);
      const previousAvailable = stock - reserved;
      const available = counted - reserved;
      if (Number.isFinite(threshold) && previousAvailable > threshold && available <= threshold) {
        const alertPrefs = await tx.one('SELECT notify_low_stock FROM aza_app.store_settings WHERE id=1');
        if (alertPrefs?.notify_low_stock !== false) {
          await tx.query(
            `INSERT INTO aza_app.notifications (user_id,type,title,message)
             SELECT u.id,'stock',$1,$2 FROM aza_app.users u
             WHERE u.active=TRUE AND (u.role='admin' OR
               (u.role='staff' AND (u.permissions @> ARRAY['inventory.read']::text[] OR u.permissions @> ARRAY['inventory.adjust']::text[])))`,
            ['تنبيه: مخزون منخفض — ' + String(product.name_ar || 'منتج'), 'وصل المخزون المتاح إلى ' + available + '، وهو عند أو أقل من حد التنبيه (' + threshold + ').']
          );
        }
      }
      await audit.recordInTransaction(tx, {
        actorUserId, action: 'inventory.stock_count_adjusted', entityType: 'product', entityId: id,
        details: { previousStock: stock, countedStock: counted, delta, reserved, reason }
      });
      return { productId: id, stock: counted, reserved, available: counted - reserved, delta, changed: true };
    });
  }

  async function lockProducts(tx, items) {
    const ids = items.map(item => item.productId);
    const rows = await tx.many(
      'SELECT id, stock, reserved, active FROM aza_app.products WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE',
      [ids]
    );
    const byId = new Map(rows.map(row => [Number(row.id), row]));
    for (const item of items) {
      const product = byId.get(item.productId);
      if (!product || product.active !== true) {
        throw Object.assign(new Error('Product is unavailable'), { status: 404 });
      }
      if (Number(product.stock) < 0 || Number(product.reserved) < 0 || Number(product.reserved) > Number(product.stock)) {
        throw Object.assign(new Error('Stock data is inconsistent'), { status: 409 });
      }
    }
    return byId;
  }

  async function writeMovement(tx, productId, type, quantity, stock, reserved, referenceType, referenceId, note) {
    await tx.query(
      'INSERT INTO aza_app.stock_movements (product_id, type, quantity, stock_after, reserved_after, reference_type, reference_id, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [productId, type, quantity, stock, reserved, referenceType || '', referenceId ?? null, String(note || '').slice(0, 300)]
    );
  }

  async function reserveItems(items, { referenceType = 'order', referenceId = null, note = 'Stock reserved', actorUserId = null } = {}) {
    const normalized = normalizeItems(items);
    return database.transaction(async tx => {
      const products = await lockProducts(tx, normalized);
      for (const item of normalized) {
        const product = products.get(item.productId);
        const available = Number(product.stock) - Number(product.reserved);
        if (available < item.quantity) {
          throw Object.assign(new Error('Insufficient available stock'), { status: 409, productId: item.productId, available });
        }
      }
      const result = [];
      for (const item of normalized) {
        const product = products.get(item.productId);
        const stock = Number(product.stock);
        const reserved = Number(product.reserved) + item.quantity;
        await tx.query('UPDATE aza_app.products SET reserved = $1, updated_at = NOW() WHERE id = $2', [reserved, item.productId]);
        await writeMovement(tx, item.productId, 'reservation', item.quantity, stock, reserved, referenceType, referenceId, note);
        result.push({ productId: item.productId, stock, reserved, available: stock - reserved });
      }
      await audit.recordInTransaction(tx, {
        actorUserId, action: 'inventory.reserved', entityType: 'stock', entityId: referenceId,
        details: { referenceType, itemCount: normalized.length, quantities: normalized }
      });
      return result;
    });
  }

  async function releaseItems(items, { referenceType = 'order', referenceId = null, note = 'Reserved stock released', actorUserId = null } = {}) {
    const normalized = normalizeItems(items);
    return database.transaction(async tx => {
      const products = await lockProducts(tx, normalized);
      for (const item of normalized) {
        if (Number(products.get(item.productId).reserved) < item.quantity) {
          throw Object.assign(new Error('Cannot release more than reserved stock'), { status: 409, productId: item.productId });
        }
      }
      const result = [];
      for (const item of normalized) {
        const product = products.get(item.productId);
        const stock = Number(product.stock);
        const reserved = Number(product.reserved) - item.quantity;
        await tx.query('UPDATE aza_app.products SET reserved = $1, updated_at = NOW() WHERE id = $2', [reserved, item.productId]);
        await writeMovement(tx, item.productId, 'release', -item.quantity, stock, reserved, referenceType, referenceId, note);
        result.push({ productId: item.productId, stock, reserved, available: stock - reserved });
      }
      await audit.recordInTransaction(tx, {
        actorUserId, action: 'inventory.released', entityType: 'stock', entityId: referenceId,
        details: { referenceType, itemCount: normalized.length, quantities: normalized }
      });
      return result;
    });
  }

  async function fulfillItems(items, { referenceType = 'order', referenceId = null, note = 'Reserved stock sold', actorUserId = null } = {}) {
    const normalized = normalizeItems(items);
    return database.transaction(async tx => {
      const products = await lockProducts(tx, normalized);
      for (const item of normalized) {
        const product = products.get(item.productId);
        if (Number(product.stock) < item.quantity || Number(product.reserved) < item.quantity) {
          throw Object.assign(new Error('Reserved stock is insufficient to fulfill sale'), { status: 409, productId: item.productId });
        }
      }
      const result = [];
      for (const item of normalized) {
        const product = products.get(item.productId);
        const stock = Number(product.stock) - item.quantity;
        const reserved = Number(product.reserved) - item.quantity;
        await tx.query('UPDATE aza_app.products SET stock = $1, reserved = $2, updated_at = NOW() WHERE id = $3', [stock, reserved, item.productId]);
        await writeMovement(tx, item.productId, 'sale', -item.quantity, stock, reserved, referenceType, referenceId, note);
        result.push({ productId: item.productId, stock, reserved, available: stock - reserved });
      }
      await audit.recordInTransaction(tx, {
        actorUserId, action: 'inventory.fulfilled', entityType: 'stock', entityId: referenceId,
        details: { referenceType, itemCount: normalized.length, quantities: normalized }
      });
      return result;
    });
  }

  return Object.freeze({ reserveItems, releaseItems, fulfillItems, listMovements, listStockLevels, reconcileStockLevels, adjustStockCount });
}

module.exports = { createInventoryRepository };
