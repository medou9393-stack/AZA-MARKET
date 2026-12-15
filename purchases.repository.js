'use strict';

const { createAuditRepository } = require('./audit.repository');

/**
 * Purchase receiving is atomic: purchase header/items, stock increments and
 * stock movement audit rows commit together. Drafts never change inventory.
 * Supplier payments are handled separately by suppliers.repository.js.
 */
function createPurchasesRepository(database) {
  if (!database || typeof database.transaction !== 'function') {
    throw new TypeError('A transactional PostgreSQL database adapter is required');
  }

  const audit = createAuditRepository(database);

  function round(value, places = 2) {
    const factor = 10 ** places;
    return Math.round((Number(value) + Number.EPSILON) * factor) / factor;
  }
  function fail(message, status = 400) { return Object.assign(new Error(message), { status }); }
  function cleanItems(items) {
    if (!Array.isArray(items) || !items.length) throw fail('At least one purchase item is required');
    const combined = new Map();
    for (const item of items) {
      const productId = Number(item.productId ?? item.product_id);
      const quantity = Number(item.quantity);
      const unitCost = Number(item.unitCost ?? item.unit_cost);
      if (!Number.isSafeInteger(productId) || productId <= 0 ||
          !Number.isFinite(quantity) || quantity <= 0 || quantity > 999999 ||
          !Number.isFinite(unitCost) || unitCost < 0 || unitCost > 999999999) {
        throw fail('Invalid product, quantity or unit cost');
      }
      const roundedQuantity = round(quantity, 3);
      if (roundedQuantity <= 0) throw fail('Purchase quantity is below the supported precision');
      const cost = round(unitCost);
      const previous = combined.get(productId);
      if (previous && previous.unitCost !== cost) throw fail('Duplicate product lines must use the same unit cost');
      const combinedQuantity = round((previous?.quantity || 0) + roundedQuantity, 3);
      if (combinedQuantity > 999999) throw fail('Combined purchase quantity is too large');
      combined.set(productId, { productId, quantity: combinedQuantity, unitCost: cost });
    }
    return [...combined.values()].sort((a, b) => a.productId - b.productId);
  }

  async function createPurchase(input = {}) {
    const supplierId = Number(input.supplierId ?? input.supplier_id);
    if (!Number.isSafeInteger(supplierId) || supplierId <= 0) throw fail('Invalid supplier id');
    const reference = String(input.reference || '').trim();
    if (!reference || reference.length > 80) throw fail('A valid purchase reference is required');
    const status = input.status || 'received';
    if (!['received', 'draft'].includes(status)) throw fail('Invalid purchase status');
    const items = cleanItems(input.items);
    if (status === 'draft' && Number(input.paid || 0) !== 0) throw fail('Draft purchases cannot record payments');
    const paidInput = Number(input.paid || 0);
    if (!Number.isFinite(paidInput) || paidInput < 0) throw fail('Invalid paid amount');
    const paymentMethod = String(input.paymentMethod || input.payment_method || 'cash').trim().toLowerCase();
    if (!['cash','card','bank','other'].includes(paymentMethod)) throw fail('Invalid purchase payment method');

    return database.transaction(async tx => {
      if (status === 'received' && paidInput > 0 && paymentMethod === 'cash') {
        const cashSessionId = Number(input.cashSessionId);
        if (!Number.isSafeInteger(cashSessionId) || cashSessionId <= 0) throw fail('An open cash shift is required for cash purchase payments', 409);
        const session = await tx.one("SELECT id FROM aza_app.cash_sessions WHERE id=$1 AND status='open' FOR UPDATE", [cashSessionId]);
        if (!session) throw fail('Cash shift is not open', 409);
      }
      const supplier = await tx.one(
        'SELECT id,balance,active FROM aza_app.suppliers WHERE id=$1 FOR UPDATE',
        [supplierId]
      );
      if (!supplier || supplier.active !== true) throw fail('Supplier is unavailable', 404);

      const ids = items.map(item => item.productId);
      const products = await tx.many(
        'SELECT id,stock,reserved,purchase_price,active FROM aza_app.products WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE',
        [ids]
      );
      const byId = new Map(products.map(product => [Number(product.id), product]));
      for (const item of items) {
        const product = byId.get(item.productId);
        if (!product || product.active !== true) throw fail('A purchase product is unavailable', 404);
        if (!Number.isFinite(Number(product.stock)) || Number(product.stock) < 0 ||
            Number(product.reserved) < 0 || Number(product.reserved) > Number(product.stock)) {
          throw fail('Product stock data is inconsistent', 409);
        }
      }

      const total = round(items.reduce((sum, item) => sum + item.quantity * item.unitCost, 0));
      const paid = round(paidInput);
      if (paid > total) throw fail('Paid amount cannot exceed purchase total');
      const purchase = await tx.one(
        'INSERT INTO aza_app.purchases (supplier_id,reference,total,paid,status,notes) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id,supplier_id,reference,total,paid,status,notes,created_at',
        [supplierId, reference, total, paid, status, String(input.notes || '').trim().slice(0, 1000)]
      );

      for (const item of items) {
        await tx.query(
          'INSERT INTO aza_app.purchase_items (purchase_id,product_id,quantity,unit_cost,total) VALUES ($1,$2,$3,$4,$5)',
          [purchase.id, item.productId, item.quantity, item.unitCost, round(item.quantity * item.unitCost)]
        );
        if (status === 'received') {
          const product = byId.get(item.productId);
          const stock = round(Number(product.stock) + item.quantity, 3);
          const reserved = Number(product.reserved);
          const previousValue = Number(product.stock) * Number(product.purchase_price || 0);
          const averageCost = stock > 0 ? round((previousValue + item.quantity * item.unitCost) / stock) : 0;
          await tx.query(
            'UPDATE aza_app.products SET stock=$1,purchase_price=$2,updated_at=NOW() WHERE id=$3',
            [stock, averageCost, item.productId]
          );
          await tx.query(
            "INSERT INTO aza_app.stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,reference_id,note) VALUES ($1,'purchase',$2,$3,$4,'purchase',$5,$6)",
            [item.productId, item.quantity, stock, reserved, purchase.id, 'استلام المشتريات ' + reference]
          );
        }
      }

      if (status === 'received') {
        if (paid > 0) {
          await tx.query(
            'INSERT INTO aza_app.supplier_payments (supplier_id,amount,method,note) VALUES ($1,$2,$3,$4)',
            [supplierId, paid, paymentMethod, 'دفعة عند استلام المشتريات ' + reference]
          );
        }
        const balance = round(Number(supplier.balance) + total - paid);
        await tx.query('UPDATE aza_app.suppliers SET balance=$1 WHERE id=$2', [balance, supplierId]);
      }
      await audit.recordInTransaction(tx, {
        actorUserId: input.actorUserId ?? input.actor_user_id ?? null,
        action: status === 'received' ? 'purchase.received' : 'purchase.draft_created',
        entityType: 'purchase',
        entityId: purchase.id,
        details: { reference, total, paid, status, itemCount: items.length }
      });
      return { ...purchase, items, stockReceived: status === 'received' };
    });
  }

  async function updateDraft(purchaseId, input = {}) {
    const id = Number(purchaseId);
    if (!Number.isSafeInteger(id) || id <= 0) throw fail('Invalid purchase id');
    const supplierId = Number(input.supplierId ?? input.supplier_id);
    if (!Number.isSafeInteger(supplierId) || supplierId <= 0) throw fail('Invalid supplier id');
    const reference = String(input.reference || '').trim();
    if (!reference || reference.length > 80) throw fail('A valid purchase reference is required');
    const items = cleanItems(input.items);
    return database.transaction(async tx => {
      const purchase = await tx.one(
        'SELECT id,supplier_id,reference,total,paid,status FROM aza_app.purchases WHERE id=$1 FOR UPDATE',
        [id]
      );
      if (!purchase) throw fail('Purchase not found', 404);
      if (purchase.status !== 'draft') throw fail('Only draft purchases can be edited', 409);
      const supplier = await tx.one(
        'SELECT id,balance,active FROM aza_app.suppliers WHERE id=$1 FOR UPDATE',
        [supplierId]
      );
      if (!supplier || supplier.active !== true) throw fail('Supplier is unavailable', 404);
      const ids = items.map(item => item.productId);
      const products = await tx.many(
        'SELECT id,stock,reserved,purchase_price,active FROM aza_app.products WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE',
        [ids]
      );
      const byId = new Map(products.map(product => [Number(product.id), product]));
      for (const item of items) {
        const product = byId.get(item.productId);
        if (!product || product.active !== true) throw fail('A purchase product is unavailable', 404);
        if (!Number.isFinite(Number(product.stock)) || Number(product.stock) < 0 ||
            Number(product.reserved) < 0 || Number(product.reserved) > Number(product.stock)) {
          throw fail('Product stock data is inconsistent', 409);
        }
      }
      const total = round(items.reduce((sum, item) => sum + item.quantity * item.unitCost, 0));
      await tx.query('DELETE FROM aza_app.purchase_items WHERE purchase_id=$1', [id]);
      for (const item of items) {
        await tx.query(
          'INSERT INTO aza_app.purchase_items (purchase_id,product_id,quantity,unit_cost,total) VALUES ($1,$2,$3,$4,$5)',
          [id, item.productId, item.quantity, item.unitCost, round(item.quantity * item.unitCost)]
        );
      }
      const updated = await tx.one(
        'UPDATE aza_app.purchases SET supplier_id=$1,reference=$2,total=$3,notes=$4 WHERE id=$5 RETURNING id,supplier_id,reference,total,paid,status,notes',
        [supplierId, reference, total, String(input.notes || '').trim().slice(0, 1000), id]
      );
      await audit.recordInTransaction(tx, {
        actorUserId: input.actorUserId ?? input.actor_user_id ?? null,
        action: 'purchase.draft_updated',
        entityType: 'purchase',
        entityId: id,
        details: { reference, total, status: 'draft', itemCount: items.length }
      });
      return { ...updated, items, stockReceived: false };
    });
  }

  async function receiveDraft(purchaseId, actorUserId = null) {
    const id = Number(purchaseId);
    if (!Number.isSafeInteger(id) || id <= 0) throw fail('Invalid purchase id');
    return database.transaction(async tx => {
      const purchase = await tx.one(
        'SELECT id,supplier_id,reference,total,paid,status FROM aza_app.purchases WHERE id=$1 FOR UPDATE',
        [id]
      );
      if (!purchase) throw fail('Purchase not found', 404);
      if (purchase.status !== 'draft') throw fail('Only draft purchases can be received', 409);
      const supplier = await tx.one(
        'SELECT id,balance,active FROM aza_app.suppliers WHERE id=$1 FOR UPDATE',
        [purchase.supplier_id]
      );
      if (!supplier || supplier.active !== true) throw fail('Supplier is unavailable', 404);
      const items = await tx.many(
        'SELECT product_id,quantity,unit_cost FROM aza_app.purchase_items WHERE purchase_id=$1 ORDER BY product_id',
        [id]
      );
      if (!items.length) throw fail('Draft purchase has no items', 409);
      const ids = items.map(item => Number(item.product_id));
      const products = await tx.many(
        'SELECT id,stock,reserved,purchase_price,active FROM aza_app.products WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE',
        [ids]
      );
      const byId = new Map(products.map(product => [Number(product.id), product]));
      for (const item of items) {
        const product = byId.get(Number(item.product_id));
        if (!product || product.active !== true) throw fail('A purchase product is unavailable', 404);
        if (Number(product.stock) < 0 || Number(product.reserved) < 0 || Number(product.reserved) > Number(product.stock)) {
          throw fail('Product stock data is inconsistent', 409);
        }
      }
      for (const item of items) {
        const productId = Number(item.product_id);
        const product = byId.get(productId);
        const quantity = Number(item.quantity);
        const stock = round(Number(product.stock) + quantity, 3);
        const previousValue = Number(product.stock) * Number(product.purchase_price || 0);
        const averageCost = stock > 0 ? round((previousValue + quantity * Number(item.unit_cost)) / stock) : 0;
        await tx.query(
          'UPDATE aza_app.products SET stock=$1,purchase_price=$2,updated_at=NOW() WHERE id=$3',
          [stock, averageCost, productId]
        );
        await tx.query(
          "INSERT INTO aza_app.stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,reference_id,note) VALUES ($1,'purchase',$2,$3,$4,'purchase',$5,$6)",
          [productId, quantity, stock, Number(product.reserved), id, 'استلام المشتريات ' + purchase.reference]
        );
      }
      const balance = round(Number(supplier.balance) + Number(purchase.total) - Number(purchase.paid));
      await tx.query("UPDATE aza_app.purchases SET status='received' WHERE id=$1", [id]);
      await tx.query('UPDATE aza_app.suppliers SET balance=$1 WHERE id=$2', [balance, supplier.id]);
      await audit.recordInTransaction(tx, {
        actorUserId,
        action: 'purchase.received',
        entityType: 'purchase',
        entityId: id,
        details: { reference: purchase.reference, total: Number(purchase.total), paid: Number(purchase.paid), status: 'received', itemCount: items.length }
      });
      return { ...purchase, status: 'received', stockReceived: true, items };
    });
  }

  async function getPurchase(purchaseId) {
    const id = Number(purchaseId);
    if (!Number.isSafeInteger(id) || id <= 0) throw fail('Invalid purchase id');
    const purchase = await database.one(
      'SELECT p.id,p.supplier_id,s.name AS supplier_name,p.reference,p.total,p.paid,p.status,p.notes,p.created_at FROM aza_app.purchases p JOIN aza_app.suppliers s ON s.id=p.supplier_id WHERE p.id=$1',
      [id]
    );
    if (!purchase) return null;
    const items = await database.many(
      'SELECT pi.id,pi.product_id,pr.name_ar AS product_name,pi.quantity,pi.unit_cost,pi.total FROM aza_app.purchase_items pi JOIN aza_app.products pr ON pr.id=pi.product_id WHERE pi.purchase_id=$1 ORDER BY pi.id',
      [id]
    );
    return { ...purchase, items };
  }

  async function listPurchases({ supplierId = null, status = null, limit = 100 } = {}) {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 100)));
    const sid = supplierId == null ? null : Number(supplierId);
    if (sid !== null && (!Number.isSafeInteger(sid) || sid <= 0)) throw fail('Invalid supplier id');
    if (status != null && !['received', 'draft'].includes(status)) throw fail('Invalid purchase status');
    return database.many(
      'SELECT p.id,p.supplier_id,s.name AS supplier_name,p.reference,p.total,p.paid,p.status,p.notes,p.created_at FROM aza_app.purchases p JOIN aza_app.suppliers s ON s.id=p.supplier_id WHERE ($1::bigint IS NULL OR p.supplier_id=$1) AND ($2::text IS NULL OR p.status=$2) ORDER BY p.created_at DESC,p.id DESC LIMIT $3',
      [sid, status, safeLimit]
    );
  }

  return Object.freeze({ createPurchase, updateDraft, receiveDraft, getPurchase, listPurchases });
}

module.exports = { createPurchasesRepository };
