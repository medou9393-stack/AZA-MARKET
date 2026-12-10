'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'aza-market-audit-'));
process.env.DATA_DIR = runtime;
process.env.DB_PATH = path.join(runtime, 'audit.db');
process.env.UPLOAD_DIR = path.join(runtime, 'uploads');

const { db, recordAudit, listAudit } = require('./database');

try {
  const actor = db.prepare(`INSERT INTO users (name,email,phone,password_hash,role)
    VALUES ('مدير تجريبي','audit@example.test','0600000000','test-hash','admin')`).run();
  const first = recordAudit({
    actorUserId: actor.lastInsertRowid, actorName: 'مدير تجريبي', actorRole: 'admin',
    action: 'staff.created', entityType: 'user', entityId: 23,
    details: { permissions: ['pos', 'orders'] }, ipAddress: '127.0.0.1'
  });
  assert.equal(first.changes, 1);
  recordAudit({ actorName: 'النظام', actorRole: 'system', action: 'backup.created', entityType: 'backup', details: {} });
  const all = listAudit();
  assert.equal(all.length, 2);
  assert.equal(all[0].action, 'backup.created');
  assert.deepEqual(all[1].details, { permissions: ['pos', 'orders'] });
  assert.equal(listAudit({ query: 'staff.created' }).length, 1);
  assert.equal(listAudit({ query: 'غير موجود' }).length, 0);
  assert.equal(listAudit({ limit: 1 }).length, 1);
  assert.throws(() => recordAudit({ action: '', entityType: 'user' }), /Invalid audit event/);
  assert.throws(() => recordAudit({ action: 'x', entityType: 'user', details: ['bad'] }), /Invalid audit event/);
  assert.throws(() => recordAudit({ action: 'x', entityType: 'user', details: { tooLarge: 'x'.repeat(11000) } }), /too large/);
  db.prepare('DELETE FROM users WHERE id=?').run(actor.lastInsertRowid);
  const preserved = db.prepare('SELECT actor_user_id,actor_name FROM audit_log WHERE id=?').get(first.lastInsertRowid);
  assert.equal(preserved.actor_user_id, null);
  assert.equal(preserved.actor_name, 'مدير تجريبي');
  console.log('PASS SQLite audit log writes, filtering, validation and actor snapshot retention');
} finally {
  db.close();
  fs.rmSync(runtime, { recursive: true, force: true });
}
