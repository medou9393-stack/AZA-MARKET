'use strict';

const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { UPLOAD_DIR } = require('./database');

const bucket = process.env.S3_BUCKET || '';
const region = process.env.S3_REGION || 'us-east-1';
const endpoint = process.env.S3_ENDPOINT || undefined;
const publicBaseUrl = (process.env.S3_PUBLIC_BASE_URL || '').replace(/\/$/, '');
const forcePathStyle = process.env.S3_FORCE_PATH_STYLE === 'true';
const isS3Configured = Boolean(bucket);
const client = isS3Configured ? new S3Client({
  region,
  ...(endpoint ? { endpoint } : {}),
  forcePathStyle,
  ...(process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY ? {
    credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY }
  } : {})
}) : null;

const extensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

function validateImage(file) {
  if (!file || !extensions[file.mimetype]) throw Object.assign(new Error('صيغة الصورة غير مدعومة'), { status: 400 });
  if (!file.buffer || file.buffer.length === 0) throw Object.assign(new Error('ملف الصورة فارغ'), { status: 400 });
  if (file.buffer.length > 5 * 1024 * 1024) throw Object.assign(new Error('حجم الصورة كبير جداً (الحد 5MB)'), { status: 400 });

  // Verify the actual file signature; never trust the client-supplied MIME type alone.
  const data = file.buffer;
  const signatures = {
    'image/jpeg': data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff,
    'image/png': data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    'image/webp': data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP'
  };
  if (!signatures[file.mimetype]) {
    throw Object.assign(new Error('محتوى الملف لا يطابق صيغة الصورة المعلنة'), { status: 400 });
  }
}

function objectKey(file) {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  return `products/${year}/${month}/${Date.now()}-${crypto.randomBytes(10).toString('hex')}.${extensions[file.mimetype]}`;
}

async function saveImage(file) {
  validateImage(file);
  const key = objectKey(file);
  if (isS3Configured) {
    await client.send(new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: file.buffer,
      ContentType: file.mimetype,
      CacheControl: 'public,max-age=31536000,immutable'
    }));
    return publicBaseUrl ? `${publicBaseUrl}/${key}` : `/media/${key}`;
  }
  const filename = path.basename(key);
  await fs.writeFile(path.join(UPLOAD_DIR, filename), file.buffer, { mode: 0o640 });
  return `/uploads/${filename}`;
}

async function getImage(key) {
  if (!isS3Configured) return null;
  if (!/^products\/\d{4}\/\d{2}\/[a-zA-Z0-9.-]+$/.test(key)) return null;
  const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return { body: Buffer.from(await response.Body.transformToByteArray()), contentType: response.ContentType || 'application/octet-stream' };
}

module.exports = { saveImage, getImage, validateImage, isS3Configured, publicBaseUrl };
