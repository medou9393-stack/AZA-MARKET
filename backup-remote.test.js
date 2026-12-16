'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const { uploadBackupToS3, listRemoteBackups, downloadBackupFromS3 } = require('./backup-remote');

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aza-backup-'));
  const source = path.join(tmp, 'daily-2026-12-16.db');
  const db = new Database(source);
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1,'marker');");
  db.close();

  const objects = new Map();
  const fakeClient = { async send(cmd) {
    const name = cmd.constructor.name;
    if (name === 'PutObjectCommand') { objects.set(cmd.input.Key, { body: cmd.input.Body, when: new Date() }); return {}; }
    if (name === 'ListObjectsV2Command') return { Contents: [...objects.entries()]
      .filter(([k]) => k.startsWith(cmd.input.Prefix))
      .map(([Key, o]) => ({ Key, Size: o.body.length, LastModified: o.when })) };
    if (name === 'GetObjectCommand') { const o = objects.get(cmd.input.Key);
      return { Body: { transformToByteArray: async () => o.body } }; }
    if (name === 'DeleteObjectCommand') { objects.delete(cmd.input.Key); return {}; }
    throw new Error('unexpected ' + name);
  } };
  const env = { BACKUP_S3_BUCKET: 'test-bucket', BACKUP_S3_PREFIX: 'backups/', BACKUP_REMOTE_RETENTION_DAYS: '30' };
  objects.set('backups/daily-2020-01-01.db', { body: Buffer.from('old'), when: new Date('2020-01-01') });

  const up = await uploadBackupToS3(source, { client: fakeClient, env });
  assert.equal(up.key, 'backups/daily-2026-12-16.db');
  assert.deepEqual(up.pruned, ['backups/daily-2020-01-01.db'], 'retention prunes old backups');
  const listed = await listRemoteBackups({ client: fakeClient, env });
  assert.equal(listed.length, 1);

  const downloaded = path.join(tmp, 'downloaded.db');
  await downloadBackupFromS3(up.key, downloaded, { client: fakeClient, env });
  const restored = path.join(tmp, 'restored.db');
  const run = spawnSync('node', ['restore-backup.js', '--file', downloaded, '--target', restored],
    { cwd: __dirname, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.ok(run.stdout.includes('Integrity OK'));
  const check = new Database(restored, { readonly: true });
  assert.equal(check.prepare('SELECT v FROM t WHERE id=1').get().v, 'marker');
  check.close();

  const corrupt = path.join(tmp, 'corrupt.db');
  fs.writeFileSync(corrupt, 'not a database');
  const bad = spawnSync('node', ['restore-backup.js', '--file', corrupt, '--target', path.join(tmp, 'x.db')],
    { cwd: __dirname, encoding: 'utf8' });
  assert.notEqual(bad.status, 0, 'corrupt backup refused');
  console.log('PASS off-box backup upload, retention, download and tested restore');
})().catch(e => { console.error(e); process.exit(1); });
