'use strict';

const { createAuditRepository } = require('./audit.repository');

/** Customer account charges and payments for the isolated aza_app schema. */
function createCustomerPaymentsRepository(database) {
  if (!database || typeof database.transaction !== 'function' ||
      typeof database.one !== 'function' || typeof database.many !== 'function') {
    throw new TypeError('A transactional PostgreSQL database adapter is required');
  }
  const audit = createAuditRepository(database);
  const fail = (message, status = 400) => Object.assign(new Error(message), { status });
  const round = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
  function customerId(value) {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0) throw fail('Invalid customer id');
    return id;
  }
  function positiveAmount(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 999999999) throw fail('Amount must be positive');
    return round(amount);
  }
  function clean(value, max) { return String(value ?? '').trim().slice(0, max); }

  async function getBalance(id) {
    const key = customerId(id);
    const row = await database.one("SELECT id,balance FROM aza_app.users WHERE id=$1 AND role='customer'", [key]);
    return row;
  }

  async function recordCharge(id, input = {}) {
    const key = customerId(id);
    const amount = positiveAmount(input.amount);
    return database.transaction(async tx => {
      const customer = await tx.one("SELECT id,balance FROM aza_app.users WHERE id=$1 AND role='customer' AND active=TRUE FOR UPDATE", [key]);
      if (!customer) throw fail('Customer not found', 404);
      const balance = round(Number(customer.balance) + amount);
      await tx.query('UPDATE aza_app.users SET balance=$1 WHERE id=$2', [balance, key]);
      await audit.recordInTransaction(tx, {
        actorUserId: input.actorUserId ?? input.actor_user_id ?? null,
        action: 'customer.charged', entityType: 'customer', entityId: key,
        details: { amount, balance }
      });
      return { customerId: key, amount, balance };
    });
  }

  async function recordPayment(id, input = {}) {
    const key = customerId(id);
    const amount = positiveAmount(input.amount);
    const method = clean(input.method || 'cash', 40).toLowerCase();
    if (!['cash','card','bank','other'].includes(method)) throw fail('Invalid customer payment method');
    const note = clean(input.note, 300);
    return database.transaction(async tx => {
      if (method === 'cash') {
        const cashSessionId = Number(input.cashSessionId);
        if (!Number.isSafeInteger(cashSessionId) || cashSessionId <= 0) throw fail('An open cash shift is required for cash customer payments', 409);
        const session = await tx.one("SELECT id FROM aza_app.cash_sessions WHERE id=$1 AND status='open' FOR UPDATE", [cashSessionId]);
        if (!session) throw fail('Cash shift is not open', 409);
      }
      const customer = await tx.one("SELECT id,balance FROM aza_app.users WHERE id=$1 AND role='customer' AND active=TRUE FOR UPDATE", [key]);
      if (!customer) throw fail('Customer not found', 404);
      const balance = round(Number(customer.balance) - amount);
      const payment = await tx.one(
        'INSERT INTO aza_app.customer_payments (customer_id,amount,method,note) VALUES ($1,$2,$3,$4) RETURNING id,customer_id,amount,method,note,created_at',
        [key, amount, method, note]
      );
      await tx.query('UPDATE aza_app.users SET balance=$1 WHERE id=$2', [balance, key]);
      await audit.recordInTransaction(tx, {
        actorUserId: input.actorUserId ?? input.actor_user_id ?? null,
        action: 'customer.payment_recorded', entityType: 'customer_payment', entityId: payment.id,
        details: { customerId: key, amount, method, balance }
      });
      return { ...payment, balance };
    });
  }

  async function listPayments(id, { limit = 100 } = {}) {
    const key = customerId(id);
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 100)));
    return database.many(
      'SELECT id,customer_id,amount,method,note,created_at FROM aza_app.customer_payments WHERE customer_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2',
      [key, safeLimit]
    );
  }

  return Object.freeze({ getBalance, recordCharge, recordPayment, listPayments });
}

module.exports = { createCustomerPaymentsRepository };
