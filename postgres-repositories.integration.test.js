'use strict';

const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createPostgresDatabase } = require('./postgres');
const { createSalesRepository } = require('./sales.repository');
const { createCustomerPaymentsRepository } = require('./customer-payments.repository');
const { createUsersRepository } = require('./users.repository');
const { createAuthService } = require('./auth-service');
const { createSuppliersRepository } = require('./suppliers.repository');
const { createPurchasesRepository } = require('./purchases.repository');
const { createCashRegisterRepository } = require('./cash-register.repository');
const { createExpensesRepository } = require('./expenses.repository');

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for PostgreSQL integration tests');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
  const database = createPostgresDatabase(pool);
  let userId = null;
  let authUserId = null;
  let productId = null;
  let supplierId = null;
  const expenseIds = [];
  const purchaseReference = 'CI-PURCHASE-' + Date.now();
  const paidPurchaseReference = 'CI-PAID-PURCHASE-' + Date.now();
  let receiptNumber = 'CI-SALE-' + Date.now();
  try {
    const user = await database.one(
      "INSERT INTO aza_app.users (name,email,phone,password_hash,role) VALUES ($1,$2,$3,$4,'customer') RETURNING id",
      ['CI customer', 'ci-' + Date.now() + '@example.test', '0600000000', 'test-only-password-hash-not-real']
    );
    userId = Number(user.id);
    const product = await database.one(
      "INSERT INTO aza_app.products (sku,name_ar,unit,stock,reserved,selling_price,purchase_price) VALUES ($1,$2,'kg',10,2,12,7) RETURNING id",
      ['CI-SALES-' + Date.now(), 'منتج اختبار المبيعات']
    );
    productId = Number(product.id);

    const sales = createSalesRepository(database);
    const cashRegister = createCashRegisterRepository(database);
    const cashSession = await cashRegister.openSession({ openingCash: 100, actorUserId: userId });
    assert.equal(cashSession.status, 'open');
    const accounts = createCustomerPaymentsRepository(database);
    const sale = await sales.createSale({
      receiptNumber, customerId: userId,
      items: [{ productId, quantity: 1 }, { productId, quantity: 1 }],
      discount: 2, paid: 30, paymentMethod: 'card', cashSessionId: cashSession.id, actorUserId: userId
    });
    assert.equal(Number(sale.subtotal), 24);
    assert.equal(Number(sale.total), 22);
    assert.equal(sale.items.length, 1);
    let inventory = await database.one('SELECT stock,reserved FROM aza_app.products WHERE id=$1', [productId]);
    assert.equal(Number(inventory.stock), 8);
    assert.equal(Number(inventory.reserved), 2);

    const returned = await sales.returnSale(sale.id, productId, 2, {
      restock: true, reason: 'CI integration return', refundMethod: 'cash', cashSessionId: cashSession.id, actorUserId: userId
    });
    assert.equal(returned.status, 'returned');
    assert.equal(Number(returned.amount), 22, 'full return refunds the discounted sale total');
    assert.equal(returned.refund_method, 'cash', 'refund method is stored independently from the original card sale');
    inventory = await database.one('SELECT stock,reserved FROM aza_app.products WHERE id=$1', [productId]);
    assert.equal(Number(inventory.stock), 10);
    assert.equal(Number(inventory.reserved), 2);
    const saleDetail = await sales.getSale(sale.id);
    assert.equal(saleDetail.returns.length, 1);
    await cashRegister.recordMovement({ sessionId: cashSession.id, direction: 'in', amount: 5, reason: 'CI cash in', actorUserId: userId });
    await cashRegister.recordMovement({ sessionId: cashSession.id, direction: 'out', amount: 3, reason: 'CI cash out', actorUserId: userId });

    const charge = await accounts.recordCharge(userId, { amount: 50, actorUserId: userId });
    assert.equal(Number(charge.balance), 50);
    const payment = await accounts.recordPayment(userId, { amount: 20, method: 'cash', note: 'CI payment', actorUserId: userId, cashSessionId: cashSession.id });
    assert.equal(Number(payment.balance), 30);
    const balance = await accounts.getBalance(userId);
    assert.equal(Number(balance.balance), 30);
    assert.equal((await accounts.listPayments(userId)).length, 1);

    const suppliers = createSuppliersRepository(database);
    const purchases = createPurchasesRepository(database);
    const supplier = await suppliers.createSupplier({ name: 'CI supplier ' + Date.now() });
    supplierId = Number(supplier.id);
    await database.query('UPDATE aza_app.suppliers SET balance=1 WHERE id=$1', [supplierId]);
    await suppliers.recordPayment(supplierId, { amount: 1, method: 'cash', note: 'CI opening cash test', actorUserId: userId, cashSessionId: cashSession.id });
    const draft = await purchases.createPurchase({
      supplierId, reference: purchaseReference, status: 'draft',
      items: [{ productId, quantity: 2, unitCost: 4 }], actorUserId: userId
    });
    assert.equal(draft.status, 'draft');
    let purchaseInventory = await database.one('SELECT stock,reserved FROM aza_app.products WHERE id=$1', [productId]);
    assert.equal(Number(purchaseInventory.stock), 10, 'draft creation must not change stock');
    await purchases.updateDraft(draft.id, {
      supplierId, reference: purchaseReference, notes: 'CI edited draft',
      items: [{ productId, quantity: 1, unitCost: 5 }, { productId, quantity: 2, unitCost: 5 }], actorUserId: userId
    });
    const editedDraft = await purchases.getPurchase(draft.id);
    assert.equal(Number(editedDraft.total), 15);
    assert.equal(editedDraft.items.length, 1);
    assert.equal(Number(editedDraft.items[0].quantity), 3);
    purchaseInventory = await database.one('SELECT stock,reserved FROM aza_app.products WHERE id=$1', [productId]);
    assert.equal(Number(purchaseInventory.stock), 10, 'editing a draft must not change stock');
    const receivedPurchase = await purchases.receiveDraft(draft.id, userId);
    assert.equal(receivedPurchase.status, 'received');
    purchaseInventory = await database.one('SELECT stock,reserved FROM aza_app.products WHERE id=$1', [productId]);
    assert.equal(Number(purchaseInventory.stock), 13, 'receiving the edited draft adds its latest quantity');
    assert.equal(Number(purchaseInventory.reserved), 2, 'purchase receiving preserves reservations');
    const supplierAfterReceive = await suppliers.getSupplier(supplierId);
    assert.equal(Number(supplierAfterReceive.balance), 15);
    await assert.rejects(() => purchases.receiveDraft(draft.id, userId), error => error.status === 409);
    purchaseInventory = await database.one('SELECT stock,reserved FROM aza_app.products WHERE id=$1', [productId]);
    assert.equal(Number(purchaseInventory.stock), 13, 'a second receipt must not add stock twice');
    assert.equal((await suppliers.listPayments(supplierId)).length, 1, 'only the separately recorded cash settlement exists before the paid purchase');
    const paidPurchase = await purchases.createPurchase({
      supplierId, reference: paidPurchaseReference, status: 'received', paid: 2,
      paymentMethod: 'cash', cashSessionId: cashSession.id, items: [{ productId, quantity: 1, unitCost: 5 }], actorUserId: userId
    });
    assert.equal(Number(paidPurchase.total), 5);
    assert.equal(Number(paidPurchase.paid), 2);
    const supplierAfterPaidPurchase = await suppliers.getSupplier(supplierId);
    assert.equal(Number(supplierAfterPaidPurchase.balance), 18, 'receiving a partly paid purchase adds only the unpaid amount to supplier balance');
    const purchasePayments = await suppliers.listPayments(supplierId);
    assert.equal(purchasePayments.length, 2);
    assert.ok(purchasePayments.some(row => Number(row.amount) === 2), 'the amount paid on receipt is recorded in the supplier payment ledger');
    const supplierPayment = await suppliers.recordPayment(supplierId, {
      amount: 3, method: 'cash', note: 'CI supplier settlement', actorUserId: userId, cashSessionId: cashSession.id
    });
    assert.equal(Number(supplierPayment.balance), 15);
    assert.equal((await suppliers.listPayments(supplierId)).length, 3, 'manual supplier payments are retained in the payment ledger');

    const expenses = createExpensesRepository(database);
    const cashExpense = await expenses.createExpense({ title: 'CI cash expense', amount: 4, paymentMethod: 'cash', actorUserId: userId, cashSessionId: cashSession.id });
    const bankExpense = await expenses.createExpense({ title: 'CI bank expense', amount: 8, paymentMethod: 'bank', actorUserId: userId });
    expenseIds.push(cashExpense.id, bankExpense.id);

    const openCash = await cashRegister.getOpenSession();
    assert.equal(Number(openCash.cash_sales), 0, 'card-paid sales do not increase the cash drawer');
    assert.equal(Number(openCash.cash_refunds), 22, 'cash refunds reduce the drawer even when the original sale used a card');
    assert.equal(Number(openCash.cash_customer_payments), 20);
    assert.equal(Number(openCash.cash_supplier_payments), 6, 'includes cash purchase payment and supplier settlements once');
    assert.equal(Number(openCash.cash_expenses), 4, 'bank-paid expenses must not reduce the cash drawer');
    assert.equal(Number(openCash.expected_cash), 90, 'cash reconciliation uses the refund method rather than the original sale method');
    assert.equal((await cashRegister.listMovements(cashSession.id)).length, 2);
    const closedCash = await cashRegister.closeSession({ sessionId: cashSession.id, countedCash: 89, actorUserId: userId });
    assert.equal(Number(closedCash.expected_cash), 90);
    assert.equal(Number(closedCash.variance), -1);
    await assert.rejects(() => cashRegister.recordMovement({ sessionId: cashSession.id, direction: 'in', amount: 1, reason: 'closed shift', actorUserId: userId }), error => error.status === 409);

    const users = createUsersRepository(database);
    const auth = createAuthService({ users });
    const registered = await auth.register({
      name: 'CI Auth Customer',
      email: 'ci-auth-' + Date.now() + '@example.test',
      phone: '+212600000001',
      password: 'CI secure password 123'
    });
    assert.equal(registered.ok, true);
    authUserId = Number(registered.user.id);
    assert.equal(registered.user.role, 'customer');
    assert.equal(Object.hasOwn(registered.user, 'password_hash'), false);
    const authenticated = await auth.login({
      email: registered.user.email,
      password: 'CI secure password 123'
    });
    assert.equal(authenticated.ok, true);
    const session = await auth.resolveSession(authenticated.session.token);
    assert.equal(Number(session.user.id), authUserId);
    assert.equal(session.csrfToken, authenticated.session.csrfToken);
    assert.equal(await auth.changePassword(authUserId, 'CI secure password 123', 'CI changed password 456'), true);
    assert.equal(await auth.resolveSession(authenticated.session.token), null, 'password change revokes prior sessions');
    const reauthenticated = await auth.login({
      email: registered.user.email,
      password: 'CI changed password 456'
    });
    assert.equal(reauthenticated.ok, true);
    assert.equal(await auth.logout(reauthenticated.session.token), true);
    assert.equal(await auth.resolveSession(reauthenticated.session.token), null);

    console.log('PASS real PostgreSQL sales, returns, cash register reconciliation, customer payments, auth and purchase lifecycle integration');
  } finally {
    if (expenseIds.length) await database.query('DELETE FROM aza_app.expenses WHERE id=ANY($1::bigint[])', [expenseIds]);
    if (receiptNumber) await database.query('DELETE FROM aza_app.sales WHERE receipt_number=$1', [receiptNumber]);
    if (userId !== null) await database.query('DELETE FROM aza_app.cash_movements WHERE session_id IN (SELECT id FROM aza_app.cash_sessions WHERE opened_by=$1)', [userId]);
    if (userId !== null) await database.query('DELETE FROM aza_app.cash_sessions WHERE opened_by=$1', [userId]);
    if (purchaseReference) await database.query('DELETE FROM aza_app.purchases WHERE reference=$1', [purchaseReference]);
    if (paidPurchaseReference) await database.query('DELETE FROM aza_app.purchases WHERE reference=$1', [paidPurchaseReference]);
    if (supplierId !== null) await database.query('DELETE FROM aza_app.supplier_payments WHERE supplier_id=$1', [supplierId]);
    if (supplierId !== null) await database.query('DELETE FROM aza_app.suppliers WHERE id=$1', [supplierId]);
    if (userId !== null) await database.query('DELETE FROM aza_app.users WHERE id=$1', [userId]);
    if (authUserId !== null) await database.query('DELETE FROM aza_app.users WHERE id=$1', [authUserId]);
    if (productId !== null) await database.query('DELETE FROM aza_app.products WHERE id=$1', [productId]);
    await pool.end();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
