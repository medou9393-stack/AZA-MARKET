'use strict';
// Create the first administrator (or reset one with explicit flags).
// Usage: ADMIN_NAME=.. ADMIN_EMAIL=.. ADMIN_PHONE=.. ADMIN_PASSWORD=.. npm run create-admin
const fs = require('fs');
const path = require('path');
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const { db } = require('./database');
const { hashPassword } = require('./auth');

const name = String(process.env.ADMIN_NAME || '').trim();
const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const phone = String(process.env.ADMIN_PHONE || '').replace(/[\s-]/g, '');
const password = String(process.env.ADMIN_PASSWORD || '');
if (name.length < 2) throw new Error('ADMIN_NAME is required');
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('ADMIN_EMAIL must be a valid email');
if (!/^(\+212|0)[5-7]\d{8}$/.test(phone)) throw new Error('ADMIN_PHONE must be a valid Moroccan phone');
if (password.length < 12 || password.length > 256) throw new Error('ADMIN_PASSWORD must be 12-256 characters');

const existingAdmins = db.prepare("SELECT id,email FROM users WHERE role='admin'").all();
const sameEmail = db.prepare('SELECT id,role FROM users WHERE email=?').get(email);
if (sameEmail && process.env.ADMIN_RESET_PASSWORD === 'true') {
  if (sameEmail.role !== 'admin') throw new Error('Refusing to reset a non-admin account');
  db.prepare('UPDATE users SET password_hash=?,active=1 WHERE id=?').run(hashPassword(password), sameEmail.id);
  db.prepare('DELETE FROM sessions WHERE user_id=?').run(sameEmail.id);
  console.log(`Admin password reset for ${email}; existing sessions revoked.`);
} else if (sameEmail) {
  throw new Error('An account with ADMIN_EMAIL already exists (set ADMIN_RESET_PASSWORD=true to reset an admin)');
} else if (existingAdmins.length && process.env.ADMIN_ALLOW_ADDITIONAL !== 'true') {
  throw new Error('An admin already exists (set ADMIN_ALLOW_ADDITIONAL=true to add another)');
} else {
  db.prepare("INSERT INTO users (name,email,phone,password_hash,role,email_verified_at) VALUES (?,?,?,?,'admin',datetime('now'))")
    .run(name, email, phone, hashPassword(password));
  console.log(`Admin created: ${email}`);
}
db.close();
