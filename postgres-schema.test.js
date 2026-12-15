'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migrationPath = path.join(__dirname, 'supabase', 'migrations', '202612090001_aza_app_baseline.sql');
const sql = fs.readFileSync(migrationPath, 'utf8');

assert.match(sql, /CREATE SCHEMA IF NOT EXISTS aza_app/i, 'baseline is isolated in aza_app');
assert.match(sql, /CREATE TABLE IF NOT EXISTS aza_app\.stock_movements/i);
assert.match(sql, /reference_type TEXT NOT NULL DEFAULT ''/i);
assert.match(sql, /reference_id BIGINT/i);
assert.match(
  sql,
  /CREATE UNIQUE INDEX IF NOT EXISTS idx_order_stock_movement_once\s+ON aza_app\.stock_movements\(reference_id, product_id, type\)\s+WHERE reference_type = 'order'\s+AND reference_id IS NOT NULL\s+AND type IN \('reservation','release','sale'\)/i,
  'order reservation, release, and sale movements are unique per order and product'
);
assert.match(sql, /reserved NUMERIC\(14,3\) NOT NULL DEFAULT 0 CHECK \(reserved >= 0 AND reserved <= stock\)/i,
  'reserved stock cannot exceed physical stock');
assert.doesNotMatch(sql, /DROP SCHEMA|DROP TABLE|TRUNCATE\s/i, 'baseline must not destructively clear data');

const cashSql = fs.readFileSync(path.join(__dirname, 'supabase', 'migrations', '202612090002_cash_register.sql'), 'utf8');
assert.match(cashSql, /CREATE TABLE IF NOT EXISTS aza_app\.cash_sessions/i);
assert.match(cashSql, /idx_cash_one_open_session[\s\S]*?WHERE status='open'/i);
assert.match(cashSql, /CREATE TABLE IF NOT EXISTS aza_app\.cash_movements/i);
assert.doesNotMatch(cashSql, /DROP SCHEMA|DROP TABLE|TRUNCATE\s/i);

const expensePaymentSql = fs.readFileSync(path.join(__dirname, 'supabase', 'migrations', '202612100001_expense_payment_method.sql'), 'utf8');
assert.match(expensePaymentSql, /ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'unknown'/i);
assert.match(expensePaymentSql, /'cash'.*'card'.*'bank'.*'other'.*'unknown'/i);
assert.match(expensePaymentSql, /idx_expenses_payment_created/i);
assert.doesNotMatch(expensePaymentSql, /DROP SCHEMA|DROP TABLE|TRUNCATE\s/i);

const refundMethodSql = fs.readFileSync(path.join(__dirname, 'supabase', 'migrations', '202612110001_sale_return_refund_method.sql'), 'utf8');
assert.match(refundMethodSql, /ADD COLUMN IF NOT EXISTS refund_method TEXT NOT NULL DEFAULT 'unknown'/i);
assert.match(refundMethodSql, /sale_returns_refund_method_check/);
assert.match(refundMethodSql, /'cash'.*'card'.*'bank'.*'other'.*'unknown'/i);
assert.match(refundMethodSql, /idx_sale_returns_refund_method_created/i);
assert.doesNotMatch(refundMethodSql, /DROP SCHEMA|DROP TABLE|TRUNCATE\s/i);

console.log('PASS isolated PostgreSQL schema safeguards');

const permissionSql = fs.readFileSync(path.join(__dirname, 'supabase', 'migrations', '202612090003_staff_permissions.sql'), 'utf8');
assert.match(permissionSql, /ADD COLUMN IF NOT EXISTS permissions TEXT\[\]/i);
assert.match(permissionSql, /users_permissions_allowed/i);
assert.match(permissionSql, /'inventory.adjust'/i);
assert.match(permissionSql, /'reports.view'/i);
assert.doesNotMatch(permissionSql, /DROP SCHEMA|DROP TABLE|TRUNCATE\s/i);

const couponSql = fs.readFileSync(path.join(__dirname, 'supabase', 'migrations', '202612150001_coupons.sql'), 'utf8');
assert.match(couponSql, /CREATE TABLE IF NOT EXISTS aza_app\.coupons/i);
assert.match(couponSql, /CREATE TABLE IF NOT EXISTS aza_app\.coupon_redemptions/i);
assert.match(couponSql, /idx_coupons_code_upper/i);
assert.match(couponSql, /ADD COLUMN IF NOT EXISTS discount_amount/i);
assert.match(couponSql, /'coupons\.manage'/i);
assert.doesNotMatch(couponSql, /DROP SCHEMA|DROP TABLE|TRUNCATE\s/i);
console.log('PASS coupons PostgreSQL migration safeguards');
