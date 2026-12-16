'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

// Isolate this test completely: importing storage loads the SQLite module.
const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'aza-market-storage-'));
process.env.DATA_DIR = runtime;
process.env.DB_PATH = path.join(runtime, 'source.db');
process.env.UPLOAD_DIR = path.join(runtime, 'uploads');
process.env.BACKUP_RETENTION_DAYS = '30';

const { validateImage } = require('./storage');
const { db, backup, dailyBackupIfNeeded, BACKUP_DIR } = require('./database');

async function main() {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const webp = Buffer.from('RIFF0000WEBP', 'ascii');

  for (const [mimetype, buffer] of [
    ['image/jpeg', jpeg],
    ['image/png', png],
    ['image/webp', webp]
  ]) assert.doesNotThrow(() => validateImage({ mimetype, buffer }));

  assert.throws(() => validateImage({ mimetype: 'image/jpeg', buffer: png }), { status: 400 });
  assert.throws(() => validateImage({ mimetype: 'image/png', buffer: Buffer.from('not a png') }), { status: 400 });
  assert.throws(() => validateImage({ mimetype: 'image/webp', buffer: jpeg }), { status: 400 });
  assert.throws(() => validateImage({ mimetype: 'image/gif', buffer: jpeg }), { status: 400 });
  assert.throws(() => validateImage({ mimetype: 'image/jpeg', buffer: Buffer.alloc(0) }), { status: 400 });
  assert.throws(() => validateImage({ mimetype: 'image/jpeg', buffer: Buffer.alloc(5 * 1024 * 1024 + 1) }), { status: 400 });
  console.log('PASS image upload validation (JPEG/PNG/WebP signatures, MIME spoofing, empty and oversized files)');

  const category = db.prepare(
    'INSERT INTO categories (name_ar, name_fr, slug) VALUES (?, ?, ?)'
  ).run('اختبار النسخ', 'Backup test', 'backup-test');
  db.prepare(
    'INSERT INTO products (sku, name_ar, category_id, selling_price, stock) VALUES (?, ?, ?, ?, ?)'
  ).run('BACKUP-TEST-1', 'منتج اختبار النسخ', category.lastInsertRowid, 12.5, 7);

  const snapshot = await backup('restore-verification.db');
  assert.equal(snapshot, path.join(BACKUP_DIR, 'restore-verification.db'));
  assert.ok(fs.statSync(snapshot).size > 0);
  assert.equal(fs.statSync(snapshot).mode & 0o777, 0o600, 'backup file permissions should be private');

  const restored = new Database(snapshot, { readonly: true, fileMustExist: true });
  try {
    assert.equal(restored.pragma('integrity_check', { simple: true }), 'ok');
    assert.equal(restored.prepare('SELECT COUNT(*) AS count FROM categories WHERE slug = ?').get('backup-test').count, 1);
    assert.equal(restored.prepare('SELECT stock FROM products WHERE sku = ?').get('BACKUP-TEST-1').stock, 7);
    assert.equal(restored.pragma('foreign_key_check').length, 0);
  } finally {
    restored.close();
  }

  const daily = await dailyBackupIfNeeded();
  assert.ok(daily, 'first daily backup should be created');
  assert.equal(await dailyBackupIfNeeded(), null, 'second daily backup on the same UTC date should be skipped');
  console.log('PASS SQLite backup restore verification (integrity, foreign keys, representative data, permissions, daily idempotency)');
}

main().catch(error => {
  console.error('STORAGE/BACKUP TEST FAILED:', error);
  process.exitCode = 1;
}).finally(() => {
  try { db.close(); } catch (_) {}
  fs.rmSync(runtime, { recursive: true, force: true });
});
