'use strict';
// Restore a SQLite backup safely.
// Usage:
//   node restore-backup.js --file <backup.db> --target <path.db>
//   node restore-backup.js --key backups/daily-2026-12-16.db --target <path.db>
// The backup is integrity-checked before anything is replaced. Restoring
// over the live DB path requires --force and the app must be stopped first;
// the previous file is kept as <target>.pre-restore-<timestamp>.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { downloadBackupFromS3 } = require('./backup-remote');

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : null;
}
function verifyIntegrity(file) {
  const db = new Database(file, { readonly: true });
  try {
    const row = db.prepare('PRAGMA integrity_check').get();
    const value = Object.values(row)[0];
    if (value !== 'ok') throw new Error(`integrity_check failed: ${value}`);
    const tables = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get().n;
    if (!tables) throw new Error('backup contains no tables');
    return tables;
  } finally { db.close(); }
}

(async () => {
  const target = arg('target');
  if (!target) { console.error('Missing --target <path.db>'); process.exit(1); }
  let source = arg('file');
  const key = arg('key');
  if (!source && key) {
    source = path.join(path.dirname(path.resolve(target)), '.restore-download.db');
    const got = await downloadBackupFromS3(key, source);
    console.log(`Downloaded ${got.key} (${got.bytes} bytes, sha256 ${got.sha256})`);
  }
  if (!source || !fs.existsSync(source)) { console.error('Backup file not found'); process.exit(1); }
  const tables = verifyIntegrity(source);
  console.log(`Integrity OK (${tables} tables).`);
  const livePath = process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : null;
  if (livePath && path.resolve(target) === livePath && !process.argv.includes('--force')) {
    console.error('Refusing to overwrite the live DB without --force (stop the app first).');
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  if (fs.existsSync(target)) {
    const kept = `${target}.pre-restore-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.copyFileSync(target, kept);
    console.log(`Previous database kept at ${kept}`);
  }
  fs.copyFileSync(source, target);
  try { fs.chmodSync(target, 0o600); } catch (_) {}
  for (const suffix of ['-wal', '-shm']) { try { fs.unlinkSync(target + suffix); } catch (_) {} }
  verifyIntegrity(target);
  console.log(`Restored to ${target}`);
})().catch(error => { console.error(error.message); process.exit(1); });
