'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'aza-market.db');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(DATA_DIR, 'uploads');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');

for (const dir of [DATA_DIR, UPLOAD_DIR, BACKUP_DIR]) fs.mkdirSync(dir, { recursive: true });
try {
  fs.chmodSync(DATA_DIR, 0o700);
  fs.chmodSync(UPLOAD_DIR, 0o750);
  fs.chmodSync(BACKUP_DIR, 0o700);
} catch (_) { /* Windows development */ }

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = FULL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  phone TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'customer' CHECK(role IN ('customer','staff','admin')),
  address TEXT DEFAULT '',
  balance REAL NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  email_verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS auth_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK(purpose IN ('password_reset','email_verify')),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens(user_id,purpose);

CREATE TABLE IF NOT EXISTS store_settings (
  id INTEGER PRIMARY KEY CHECK(id=1),
  store_name TEXT NOT NULL DEFAULT 'AZA MARKET',
  city TEXT NOT NULL DEFAULT 'آيت ملول',
  address TEXT NOT NULL DEFAULT 'آيت ملول، المغرب',
  phone TEXT NOT NULL DEFAULT '0612 34 56 78',
  email TEXT NOT NULL DEFAULT 'hello@azamarket.ma',
  opening_hours TEXT NOT NULL DEFAULT 'يومياً من 08:00 إلى 22:00',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO store_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  csrf_token TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name_ar TEXT NOT NULL,
  name_fr TEXT NOT NULL DEFAULT '',
  slug TEXT NOT NULL UNIQUE,
  icon TEXT NOT NULL DEFAULT '🛒',
  image TEXT DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sku TEXT NOT NULL UNIQUE,
  barcode TEXT UNIQUE,
  name_ar TEXT NOT NULL,
  name_fr TEXT NOT NULL DEFAULT '',
  description TEXT DEFAULT '',
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  image TEXT DEFAULT '',
  purchase_price REAL NOT NULL DEFAULT 0 CHECK(purchase_price >= 0),
  selling_price REAL NOT NULL DEFAULT 0 CHECK(selling_price >= 0),
  stock REAL NOT NULL DEFAULT 0 CHECK(stock >= 0),
  reserved REAL NOT NULL DEFAULT 0 CHECK(reserved >= 0 AND reserved <= stock),
  unit TEXT NOT NULL DEFAULT 'piece' CHECK(unit IN ('piece','kg','gram','liter','box')),
  low_stock_threshold REAL NOT NULL DEFAULT 5,
  expiry_date TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_products_category ON products(category_id);
CREATE INDEX IF NOT EXISTS idx_products_active ON products(active);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_number TEXT NOT NULL UNIQUE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  fulfillment TEXT NOT NULL CHECK(fulfillment IN ('pickup','delivery')),
  status TEXT NOT NULL DEFAULT 'NEW' CHECK(status IN ('NEW','CONFIRMED','PREPARING','READY_FOR_PICKUP','OUT_FOR_DELIVERY','DELIVERED','CANCELLED')),
  payment_method TEXT NOT NULL DEFAULT 'cash',
  payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK(payment_status IN ('unpaid','paid')),
  products_subtotal REAL NOT NULL DEFAULT 0,
  delivery_fee REAL NOT NULL DEFAULT 0,
  total REAL NOT NULL DEFAULT 0,
  qr_token TEXT UNIQUE,
  notes TEXT DEFAULT '',
  confirmed_at TEXT,
  ready_at TEXT,
  delivered_at TEXT,
  handover_confirmed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  name_snapshot TEXT NOT NULL,
  unit_snapshot TEXT NOT NULL,
  price_snapshot REAL NOT NULL,
  cost_snapshot REAL NOT NULL,
  quantity_ordered REAL NOT NULL CHECK(quantity_ordered > 0),
  quantity_actual REAL NOT NULL DEFAULT 0,
  reviewed INTEGER NOT NULL DEFAULT 0,
  collected INTEGER NOT NULL DEFAULT 0,
  missing_reason TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);

CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  note TEXT DEFAULT '',
  actor_name TEXT NOT NULL DEFAULT 'النظام',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  order_id INTEGER REFERENCES orders(id) ON DELETE CASCADE,
  type TEXT NOT NULL DEFAULT 'order',
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id,read);

CREATE TABLE IF NOT EXISTS stock_movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  type TEXT NOT NULL CHECK(type IN ('purchase','sale','reservation','release','return','adjustment','waste')),
  quantity REAL NOT NULL,
  stock_after REAL,
  reserved_after REAL,
  reference_type TEXT DEFAULT '',
  reference_id INTEGER,
  note TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_stock_product ON stock_movements(product_id);

CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  phone TEXT DEFAULT '',
  address TEXT DEFAULT '',
  balance REAL NOT NULL DEFAULT 0,
  notes TEXT DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS purchases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  reference TEXT NOT NULL UNIQUE,
  total REAL NOT NULL DEFAULT 0,
  paid REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'received' CHECK(status IN ('received','draft')),
  notes TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS purchase_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  purchase_id INTEGER NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  quantity REAL NOT NULL CHECK(quantity > 0),
  unit_cost REAL NOT NULL CHECK(unit_cost >= 0),
  total REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS supplier_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  amount REAL NOT NULL CHECK(amount > 0),
  method TEXT NOT NULL DEFAULT 'cash',
  note TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  receipt_number TEXT NOT NULL UNIQUE,
  order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  customer_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  subtotal REAL NOT NULL,
  discount REAL NOT NULL DEFAULT 0,
  delivery_fee REAL NOT NULL DEFAULT 0,
  total REAL NOT NULL,
  paid REAL NOT NULL,
  change_amount REAL NOT NULL DEFAULT 0,
  cost_total REAL NOT NULL DEFAULT 0,
  gross_profit REAL NOT NULL DEFAULT 0,
  payment_method TEXT NOT NULL DEFAULT 'cash',
  idempotency_key TEXT,
  idempotency_payload_hash TEXT,
  status TEXT NOT NULL DEFAULT 'completed' CHECK(status IN ('completed','returned','partial_return')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sales_created ON sales(created_at);

CREATE TABLE IF NOT EXISTS sale_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  name_snapshot TEXT NOT NULL,
  unit_snapshot TEXT NOT NULL,
  quantity REAL NOT NULL,
  unit_price REAL NOT NULL,
  unit_cost REAL NOT NULL,
  line_total REAL NOT NULL,
  line_cost REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS sale_returns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  quantity REAL NOT NULL CHECK(quantity > 0),
  amount REAL NOT NULL,
  cost_amount REAL NOT NULL DEFAULT 0,
  restock INTEGER NOT NULL DEFAULT 1,
  refund_method TEXT NOT NULL DEFAULT 'unknown' CHECK(refund_method IN ('cash','card','bank','other','unknown')),
  reason TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS customer_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount REAL NOT NULL CHECK(amount > 0),
  method TEXT NOT NULL DEFAULT 'cash',
  note TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  amount REAL NOT NULL CHECK(amount > 0),
  category TEXT NOT NULL DEFAULT 'other',
  expense_date TEXT NOT NULL DEFAULT (date('now')),
  payment_method TEXT NOT NULL DEFAULT 'unknown' CHECK(payment_method IN ('cash','card','bank','other','unknown')),
  notes TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS cash_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  opening_cash REAL NOT NULL CHECK(opening_cash >= 0),
  sales_start_id INTEGER NOT NULL DEFAULT 0,
  returns_start_id INTEGER NOT NULL DEFAULT 0,
  customer_payments_start_id INTEGER NOT NULL DEFAULT 0,
  supplier_payments_start_id INTEGER NOT NULL DEFAULT 0,
  expenses_start_id INTEGER NOT NULL DEFAULT 0,
  opened_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  opened_at TEXT NOT NULL DEFAULT (datetime('now')),
  closing_cash REAL,
  expected_cash REAL,
  variance REAL,
  closed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  closed_at TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cash_one_open_session ON cash_sessions(status) WHERE status='open';

CREATE TABLE IF NOT EXISTS cash_movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES cash_sessions(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK(direction IN ('in','out')),
  amount REAL NOT NULL CHECK(amount > 0),
  reason TEXT NOT NULL,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_cash_movements_session ON cash_movements(session_id,created_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  details TEXT NOT NULL DEFAULT '{}',
  ip_address TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_log(actor_user_id,created_at DESC);

CREATE TABLE IF NOT EXISTS coupons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  discount_type TEXT NOT NULL CHECK(discount_type IN ('percent','fixed')),
  discount_value REAL NOT NULL CHECK(discount_value > 0),
  min_subtotal REAL NOT NULL DEFAULT 0 CHECK(min_subtotal >= 0),
  max_discount REAL CHECK(max_discount IS NULL OR max_discount > 0),
  starts_at TEXT,
  ends_at TEXT,
  usage_limit INTEGER CHECK(usage_limit IS NULL OR usage_limit > 0),
  per_customer_limit INTEGER CHECK(per_customer_limit IS NULL OR per_customer_limit > 0),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK(used_count >= 0),
  active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS coupon_redemptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  coupon_id INTEGER NOT NULL REFERENCES coupons(id) ON DELETE CASCADE,
  order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  discount_amount REAL NOT NULL DEFAULT 0 CHECK(discount_amount >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','released')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  released_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_coupon ON coupon_redemptions(coupon_id,status);
CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_user ON coupon_redemptions(coupon_id,user_id,status);
`);

// Safe, repeatable schema upgrades for existing SQLite installations.
const salesColumns = new Set(db.prepare('PRAGMA table_info(sales)').all().map(column => column.name));
if (!salesColumns.has('idempotency_key')) db.exec('ALTER TABLE sales ADD COLUMN idempotency_key TEXT');
if (!salesColumns.has('idempotency_payload_hash')) db.exec('ALTER TABLE sales ADD COLUMN idempotency_payload_hash TEXT');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_idempotency_key ON sales(idempotency_key) WHERE idempotency_key IS NOT NULL');
const userColumns = new Set(db.prepare('PRAGMA table_info(users)').all().map(column => column.name));
if (!userColumns.has('permissions')) db.exec('ALTER TABLE users ADD COLUMN permissions TEXT');
if (!userColumns.has('email_verified_at')) {
  db.exec('ALTER TABLE users ADD COLUMN email_verified_at TEXT');
  // Existing and admin-created accounts predate verification: keep them working.
  db.exec("UPDATE users SET email_verified_at=datetime('now') WHERE email_verified_at IS NULL");
}
db.exec(`CREATE TABLE IF NOT EXISTS auth_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK(purpose IN ('password_reset','email_verify')),
  token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')) );
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens(user_id,purpose);
CREATE TABLE IF NOT EXISTS store_settings (
  id INTEGER PRIMARY KEY CHECK(id=1),
  store_name TEXT NOT NULL DEFAULT 'AZA MARKET', city TEXT NOT NULL DEFAULT 'آيت ملول',
  address TEXT NOT NULL DEFAULT 'آيت ملول، المغرب', phone TEXT NOT NULL DEFAULT '0612 34 56 78',
  email TEXT NOT NULL DEFAULT 'hello@azamarket.ma',
  opening_hours TEXT NOT NULL DEFAULT 'يومياً من 08:00 إلى 22:00',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')) );
INSERT OR IGNORE INTO store_settings (id) VALUES (1);`);
const expenseColumns = new Set(db.prepare('PRAGMA table_info(expenses)').all().map(column => column.name));
if (!expenseColumns.has('payment_method')) db.exec("ALTER TABLE expenses ADD COLUMN payment_method TEXT NOT NULL DEFAULT 'unknown'");
const returnColumns = new Set(db.prepare('PRAGMA table_info(sale_returns)').all().map(column => column.name));
if (!returnColumns.has('refund_method')) db.exec("ALTER TABLE sale_returns ADD COLUMN refund_method TEXT NOT NULL DEFAULT 'unknown'");
const cashSessionColumns = new Set(db.prepare('PRAGMA table_info(cash_sessions)').all().map(column => column.name));
for (const [name, definition] of Object.entries({
  sales_start_id: 'INTEGER NOT NULL DEFAULT 0',
  returns_start_id: 'INTEGER NOT NULL DEFAULT 0',
  customer_payments_start_id: 'INTEGER NOT NULL DEFAULT 0',
  supplier_payments_start_id: 'INTEGER NOT NULL DEFAULT 0',
  expenses_start_id: 'INTEGER NOT NULL DEFAULT 0'
})) if (!cashSessionColumns.has(name)) db.exec('ALTER TABLE cash_sessions ADD COLUMN ' + name + ' ' + definition);
const orderColumns = new Set(db.prepare('PRAGMA table_info(orders)').all().map(column => column.name));
if (!orderColumns.has('quoted_total')) db.exec('ALTER TABLE orders ADD COLUMN quoted_total REAL NOT NULL DEFAULT 0');
if (!orderColumns.has('customer_approval_status')) db.exec("ALTER TABLE orders ADD COLUMN customer_approval_status TEXT NOT NULL DEFAULT 'not_required'");
if (!orderColumns.has('customer_approved_at')) db.exec('ALTER TABLE orders ADD COLUMN customer_approved_at TEXT');
db.exec("UPDATE orders SET quoted_total=total WHERE quoted_total=0 AND total>0");
for (const [name, definition] of Object.entries({
  coupon_id: 'INTEGER REFERENCES coupons(id) ON DELETE SET NULL',
  coupon_code: "TEXT NOT NULL DEFAULT ''",
  coupon_discount_type: 'TEXT',
  coupon_discount_value: 'REAL',
  coupon_min_subtotal: 'REAL NOT NULL DEFAULT 0',
  coupon_max_discount: 'REAL',
  discount_amount: 'REAL NOT NULL DEFAULT 0'
})) if (!orderColumns.has(name)) db.exec('ALTER TABLE orders ADD COLUMN ' + name + ' ' + definition);
if (!salesColumns.has('coupon_code')) db.exec("ALTER TABLE sales ADD COLUMN coupon_code TEXT NOT NULL DEFAULT ''");

try { fs.chmodSync(DB_PATH, 0o600); } catch (_) {}

function transaction(fn) {
  // better-sqlite3 wraps the function in BEGIN/COMMIT and rolls back on error.
  // .immediate() acquires the write lock before reading, preventing overselling.
  return db.transaction(fn).immediate();
}

function recordAudit(input = {}) {
  const action = String(input.action || '').trim();
  const entityType = String(input.entityType || '').trim();
  const actorName = String(input.actorName || 'النظام').trim().slice(0, 120);
  const actorRole = String(input.actorRole || 'system').trim().slice(0, 30);
  const entityId = input.entityId == null ? null : String(input.entityId).slice(0, 120);
  const ipAddress = input.ipAddress == null ? null : String(input.ipAddress).slice(0, 64);
  const details = input.details == null ? {} : input.details;
  if (!action || action.length > 100 || !entityType || entityType.length > 80 ||
      !details || typeof details !== 'object' || Array.isArray(details)) {
    throw Object.assign(new Error('Invalid audit event'), { status: 400 });
  }
  const encoded = JSON.stringify(details);
  if (encoded.length > 10000) throw Object.assign(new Error('Audit details are too large'), { status: 400 });
  const actorUserId = Number.isSafeInteger(Number(input.actorUserId)) && Number(input.actorUserId) > 0
    ? Number(input.actorUserId) : null;
  return db.prepare(`INSERT INTO audit_log
    (actor_user_id,actor_name,actor_role,action,entity_type,entity_id,details,ip_address)
    VALUES (?,?,?,?,?,?,?,?)`).run(actorUserId, actorName, actorRole, action, entityType, entityId, encoded, ipAddress);
}

function listAudit({ limit = 100, query = '' } = {}) {
  const safeLimit = Math.min(200, Math.max(1, Number.isSafeInteger(Number(limit)) ? Number(limit) : 100));
  const term = String(query || '').trim().slice(0, 120);
  return db.prepare(`SELECT id,actor_user_id,actor_name,actor_role,action,entity_type,entity_id,details,ip_address,created_at
    FROM audit_log
    WHERE ?='' OR action LIKE ? OR entity_type LIKE ? OR COALESCE(entity_id,'') LIKE ?
      OR actor_name LIKE ?
    ORDER BY id DESC LIMIT ?`).all(term, `%${term}%`, `%${term}%`, `%${term}%`, `%${term}%`, safeLimit)
    .map(row => ({ ...row, details: (() => { try { return JSON.parse(row.details); } catch (_) { return {}; } })() }));
}

function backup(filename) {
  const safe = (filename || `aza-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.db`)
    .replace(/[^a-zA-Z0-9._-]/g, '-');
  const target = path.join(BACKUP_DIR, safe);
  return db.backup(target).then(() => {
    try { fs.chmodSync(target, 0o600); } catch (_) {}
    const retentionDays = Number(process.env.BACKUP_RETENTION_DAYS || 30);
    if (Number.isFinite(retentionDays) && retentionDays > 0) {
      const cutoff = Date.now() - retentionDays * 86400000;
      for (const name of fs.readdirSync(BACKUP_DIR)) {
        if (!name.startsWith('daily-') || !name.endsWith('.db')) continue;
        const file = path.join(BACKUP_DIR, name);
        try { if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file); } catch (_) {}
      }
    }
    return target;
  });
}

function dailyBackupIfNeeded() {
  const stamp = new Date().toISOString().slice(0, 10);
  if (fs.readdirSync(BACKUP_DIR).some(name => name.includes(stamp))) return Promise.resolve(null);
  return backup(`daily-${stamp}.db`);
}

module.exports = { db, transaction, recordAudit, listAudit, backup, dailyBackupIfNeeded, DB_PATH, DATA_DIR, UPLOAD_DIR, BACKUP_DIR, ROOT };
