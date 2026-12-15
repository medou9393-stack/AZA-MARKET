'use strict';

const { createAuditRepository } = require('./audit.repository');

/** Expense tracking for the isolated aza_app PostgreSQL schema. */
function createExpensesRepository(database) {
  if (!database || typeof database.transaction !== 'function') {
    throw new TypeError('A transactional PostgreSQL database adapter is required');
  }

  const audit = createAuditRepository(database);
  function fail(message) { return Object.assign(new Error(message), { status: 400 }); }
  function cleanText(value, max) { return String(value ?? '').trim().slice(0, max); }
  function validAmount(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0 || n > 999999999) throw fail('Expense amount must be positive');
    return Math.round((n + Number.EPSILON) * 100) / 100;
  }
  function validDate(value) {
    if (!value) return null;
    const s = String(value);
    const parsed = new Date(s + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== s) throw fail('Invalid expense date');
    return s;
  }

  async function createExpense(input = {}) {
    const title = cleanText(input.title, 180);
    const category = cleanText(input.category || 'other', 60);
    if (!title) throw fail('Expense title is required');
    const amount = validAmount(input.amount);
    const expenseDate = validDate(input.expenseDate ?? input.expense_date);
    const paymentMethod = cleanText(input.paymentMethod ?? input.payment_method ?? 'unknown', 20).toLowerCase();
    if (!['cash','card','bank','other','unknown'].includes(paymentMethod)) throw fail('Invalid expense payment method');
    return database.transaction(async tx => {
      if (paymentMethod === 'cash') {
        const cashSessionId = Number(input.cashSessionId);
        if (!Number.isSafeInteger(cashSessionId) || cashSessionId <= 0) throw Object.assign(new Error('An open cash shift is required for cash expenses'), { status: 409 });
        const session = await tx.one("SELECT id FROM aza_app.cash_sessions WHERE id=$1 AND status='open' FOR UPDATE", [cashSessionId]);
        if (!session) throw Object.assign(new Error('Cash shift is not open'), { status: 409 });
      }
      const expense = await tx.one(
        'INSERT INTO aza_app.expenses (title,amount,category,expense_date,payment_method,notes) VALUES ($1,$2,$3,COALESCE($4::date,CURRENT_DATE),$5,$6) RETURNING id,title,amount,category,expense_date,payment_method,notes,created_at',
        [title, amount, category, expenseDate, paymentMethod, cleanText(input.notes, 1000)]
      );
      await audit.recordInTransaction(tx, {
        actorUserId: input.actorUserId ?? input.actor_user_id ?? null,
        action: 'expense.created',
        entityType: 'expense',
        entityId: expense.id,
        details: { amount: expense.amount, category: expense.category, expenseDate: expense.expense_date, paymentMethod: expense.payment_method }
      });
      return expense;
    });
  }

  async function getExpense(expenseId) {
    const id = Number(expenseId);
    if (!Number.isSafeInteger(id) || id <= 0) throw fail('Invalid expense id');
    return database.one(
      'SELECT id,title,amount,category,expense_date,payment_method,notes,created_at FROM aza_app.expenses WHERE id=$1',
      [id]
    );
  }

  async function listExpenses({ from = null, to = null, category = null, limit = 100 } = {}) {
    const start = validDate(from);
    const end = validDate(to);
    if (start && end && start > end) throw fail('Start date must not be after end date');
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 100)));
    const cat = category == null || String(category).trim() === '' ? null : cleanText(category, 60);
    return database.many(
      'SELECT id,title,amount,category,expense_date,payment_method,notes,created_at FROM aza_app.expenses WHERE ($1::date IS NULL OR expense_date >= $1::date) AND ($2::date IS NULL OR expense_date <= $2::date) AND ($3::text IS NULL OR category=$3) ORDER BY expense_date DESC,id DESC LIMIT $4',
      [start, end, cat, safeLimit]
    );
  }

  async function summarizeExpenses({ from = null, to = null } = {}) {
    const start = validDate(from);
    const end = validDate(to);
    if (start && end && start > end) throw fail('Start date must not be after end date');
    return database.one(
      'SELECT COALESCE(SUM(amount),0) AS total,COUNT(*)::int AS count FROM aza_app.expenses WHERE ($1::date IS NULL OR expense_date >= $1::date) AND ($2::date IS NULL OR expense_date <= $2::date)',
      [start, end]
    );
  }

  return Object.freeze({ createExpense, getExpense, listExpenses, summarizeExpenses });
}

module.exports = { createExpensesRepository };
