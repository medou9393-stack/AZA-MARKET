'use strict';

const { createAuditRepository } = require('./audit.repository');

/** Supplier records and payments for the isolated aza_app PostgreSQL schema. */
function createSuppliersRepository(database) {
  if (!database || typeof database.transaction !== 'function') {
    throw new TypeError('A transactional PostgreSQL database adapter is required');
  }

  const audit = createAuditRepository(database);

  function text(value, max = 300) { return String(value ?? '').trim().slice(0, max); }
  function positiveId(value) {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0) throw Object.assign(new Error('Invalid supplier id'), { status: 400 });
    return id;
  }
  function amount(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0 || n > 999999999) throw Object.assign(new Error('Invalid payment amount'), { status: 400 });
    return Math.round((n + Number.EPSILON) * 100) / 100;
  }

  async function createSupplier(input = {}) {
    const name = text(input.name, 160);
    if (!name) throw Object.assign(new Error('Supplier name is required'), { status: 400 });
    return database.transaction(async tx => {
      const supplier = await tx.one(
        'INSERT INTO aza_app.suppliers (name,phone,address,notes) VALUES ($1,$2,$3,$4) RETURNING id,name,phone,address,balance,notes,active,created_at',
        [name, text(input.phone, 40), text(input.address, 300), text(input.notes, 1000)]
      );
      await audit.recordInTransaction(tx, {
        actorUserId: input.actorUserId ?? input.actor_user_id ?? null,
        action: 'supplier.created', entityType: 'supplier', entityId: supplier.id,
        details: { active: supplier.active }
      });
      return supplier;
    });
  }

  async function getSupplier(supplierId) {
    const id = positiveId(supplierId);
    return database.one('SELECT id,name,phone,address,balance,notes,active,created_at FROM aza_app.suppliers WHERE id=$1', [id]);
  }

  async function listSuppliers({ includeInactive = false, limit = 100 } = {}) {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 100)));
    return database.many(
      'SELECT id,name,phone,address,balance,notes,active,created_at FROM aza_app.suppliers WHERE ($1::boolean OR active=TRUE) ORDER BY name,id LIMIT $2',
      [includeInactive === true, safeLimit]
    );
  }

  async function updateSupplier(supplierId, input = {}) {
    const id = positiveId(supplierId);
    const name = text(input.name, 160);
    if (!name) throw Object.assign(new Error('Supplier name is required'), { status: 400 });
    return database.transaction(async tx => {
      const supplier = await tx.one(
        'UPDATE aza_app.suppliers SET name=$1,phone=$2,address=$3,notes=$4,active=$5 WHERE id=$6 RETURNING id,name,phone,address,balance,notes,active,created_at',
        [name, text(input.phone, 40), text(input.address, 300), text(input.notes, 1000), input.active !== false, id]
      );
      if (!supplier) return null;
      await audit.recordInTransaction(tx, {
        actorUserId: input.actorUserId ?? input.actor_user_id ?? null,
        action: 'supplier.updated', entityType: 'supplier', entityId: id,
        details: { active: supplier.active }
      });
      return supplier;
    });
  }

  async function recordPayment(supplierId, input = {}) {
    const id = positiveId(supplierId);
    const value = amount(input.amount);
    const method = text(input.method || 'cash', 40).toLowerCase();
    if (!['cash','card','bank','other'].includes(method)) throw Object.assign(new Error('Invalid supplier payment method'), { status: 400 });
    return database.transaction(async tx => {
      if (method === 'cash') {
        const cashSessionId = Number(input.cashSessionId);
        if (!Number.isSafeInteger(cashSessionId) || cashSessionId <= 0) throw Object.assign(new Error('An open cash shift is required for cash supplier payments'), { status: 409 });
        const session = await tx.one("SELECT id FROM aza_app.cash_sessions WHERE id=$1 AND status='open' FOR UPDATE", [cashSessionId]);
        if (!session) throw Object.assign(new Error('Cash shift is not open'), { status: 409 });
      }
      const supplier = await tx.one('SELECT id,balance,active FROM aza_app.suppliers WHERE id=$1 FOR UPDATE', [id]);
      if (!supplier || supplier.active !== true) throw Object.assign(new Error('Supplier is unavailable'), { status: 404 });
      const balance = Math.round((Number(supplier.balance) - value + Number.EPSILON) * 100) / 100;
      if (balance < -0.005) throw Object.assign(new Error('Payment exceeds supplier balance'), { status: 409 });
      const payment = await tx.one(
        'INSERT INTO aza_app.supplier_payments (supplier_id,amount,method,note) VALUES ($1,$2,$3,$4) RETURNING id,supplier_id,amount,method,note,created_at',
        [id, value, method, text(input.note, 300)]
      );
      await tx.query('UPDATE aza_app.suppliers SET balance=$1 WHERE id=$2', [Math.max(0, balance), id]);
      await audit.recordInTransaction(tx, {
        actorUserId: input.actorUserId ?? input.actor_user_id ?? null,
        action: 'supplier.payment_recorded',
        entityType: 'supplier_payment',
        entityId: payment.id,
        details: { supplierId: id, amount: value, method: payment.method, remainingBalance: Math.max(0, balance) }
      });
      return { ...payment, balance: Math.max(0, balance) };
    });
  }

  async function listPayments(supplierId, { limit = 100 } = {}) {
    const id = positiveId(supplierId);
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 100)));
    return database.many(
      'SELECT id,supplier_id,amount,method,note,created_at FROM aza_app.supplier_payments WHERE supplier_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2',
      [id, safeLimit]
    );
  }

  return Object.freeze({ createSupplier, getSupplier, listSuppliers, updateSupplier, recordPayment, listPayments });
}

module.exports = { createSuppliersRepository };
