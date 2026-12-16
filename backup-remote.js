'use strict';
// Off-box backups to any S3-compatible storage. Configure via env:
// BACKUP_S3_BUCKET (falls back to S3_BUCKET), BACKUP_S3_PREFIX (default
// "backups/"), plus the S3_* connection vars already used by storage.js
// (S3_REGION, S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY,
// S3_FORCE_PATH_STYLE). Retention: BACKUP_REMOTE_RETENTION_DAYS (default 30).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { S3Client, PutObjectCommand, GetObjectCommand, ListObjectsV2Command, DeleteObjectCommand } =
  require('@aws-sdk/client-s3');

function backupConfig(env = process.env) {
  return {
    bucket: String(env.BACKUP_S3_BUCKET || env.S3_BUCKET || ''),
    prefix: String(env.BACKUP_S3_PREFIX || 'backups/').replace(/^\//, ''),
    retentionDays: Number(env.BACKUP_REMOTE_RETENTION_DAYS || 30)
  };
}
function isBackupS3Configured(env = process.env) { return Boolean(backupConfig(env).bucket); }
function createClient(env = process.env) {
  return new S3Client({
    region: env.S3_REGION || 'us-east-1',
    ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
    forcePathStyle: env.S3_FORCE_PATH_STYLE === 'true',
    ...(env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY ? {
      credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY }
    } : {})
  });
}

async function uploadBackupToS3(filePath, { client, env = process.env } = {}) {
  const config = backupConfig(env);
  if (!config.bucket) throw new Error('BACKUP_S3_BUCKET/S3_BUCKET is not configured');
  const body = fs.readFileSync(filePath);
  const key = config.prefix + path.basename(filePath);
  const s3 = client || createClient(env);
  await s3.send(new PutObjectCommand({
    Bucket: config.bucket, Key: key, Body: body,
    ContentType: 'application/vnd.sqlite3',
    Metadata: { sha256: crypto.createHash('sha256').update(body).digest('hex') }
  }));
  const pruned = await pruneRemoteBackups({ client: s3, env }).catch(() => []);
  return { bucket: config.bucket, key, bytes: body.length, pruned };
}

async function listRemoteBackups({ client, env = process.env } = {}) {
  const config = backupConfig(env);
  if (!config.bucket) throw new Error('BACKUP_S3_BUCKET/S3_BUCKET is not configured');
  const s3 = client || createClient(env);
  const out = await s3.send(new ListObjectsV2Command({ Bucket: config.bucket, Prefix: config.prefix }));
  return (out.Contents || []).filter(o => o.Key.endsWith('.db'))
    .map(o => ({ key: o.Key, size: o.Size, lastModified: o.LastModified }))
    .sort((a, b) => String(b.key).localeCompare(String(a.key)));
}

async function pruneRemoteBackups({ client, env = process.env } = {}) {
  const config = backupConfig(env);
  if (!Number.isFinite(config.retentionDays) || config.retentionDays <= 0) return [];
  const cutoff = Date.now() - config.retentionDays * 86400000;
  const s3 = client || createClient(env);
  const removed = [];
  for (const item of await listRemoteBackups({ client: s3, env })) {
    const when = item.lastModified ? new Date(item.lastModified).getTime() : 0;
    if (when && when < cutoff) {
      await s3.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: item.key }));
      removed.push(item.key);
    }
  }
  return removed;
}

async function downloadBackupFromS3(key, targetPath, { client, env = process.env } = {}) {
  const config = backupConfig(env);
  if (!config.bucket) throw new Error('BACKUP_S3_BUCKET/S3_BUCKET is not configured');
  const s3 = client || createClient(env);
  const response = await s3.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
  const body = Buffer.from(await response.Body.transformToByteArray());
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, body, { mode: 0o600 });
  return { key, targetPath, bytes: body.length,
    sha256: crypto.createHash('sha256').update(body).digest('hex') };
}

module.exports = { backupConfig, isBackupS3Configured, uploadBackupToS3,
  listRemoteBackups, pruneRemoteBackups, downloadBackupFromS3 };
