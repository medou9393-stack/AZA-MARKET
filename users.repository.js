'use strict';

const { normalizePermissions } = require('./staff-permissions');

const { createAuditRepository } = require('./audit.repository');

const ROLES = new Set(['customer', 'staff', 'admin']);

function createUsersRepository(database) {
  if (!database || typeof database.one !== 'function' || typeof database.many !== 'function' || typeof database.query !== 'function' || typeof database.transaction !== 'function') {
    throw new TypeError('A PostgreSQL database adapter is required');
  }

  const audit = createAuditRepository(database);

  async function createUser({ name, email, phone, passwordHash, role = 'customer', address = '', permissions, actorUserId = null } = {}) {
    const cleanName = String(name || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPhone = String(phone || '').trim();
    const cleanAddress = String(address || '').trim();
    if (cleanName.length < 2 || cleanName.length > 120) throw new TypeError('A valid user name is required');
    const emailParts = cleanEmail.split('@');
    if (emailParts.length !== 2 || !emailParts[0] || !emailParts[1].includes('.') || [...cleanEmail].some(char => char.charCodeAt(0) <= 32) || cleanEmail.length > 254) throw new TypeError('A valid email is required');
    if (!cleanPhone || cleanPhone.length > 32) throw new TypeError('A valid phone is required');
    if (typeof passwordHash !== 'string' || passwordHash.length < 20 || passwordHash.length > 512) throw new TypeError('A password hash is required');
    if (!ROLES.has(role)) throw new TypeError('Unsupported user role');
    if (cleanAddress.length > 1000) throw new TypeError('Address is too long');
    const staffPermissions = role === 'staff' ? normalizePermissions(permissions) : [];
    return database.transaction(async tx => {
      const user = await tx.one(
        'INSERT INTO aza_app.users (name,email,phone,password_hash,role,address,permissions) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id,name,email,phone,role,address,permissions,balance,active,created_at',
        [cleanName, cleanEmail, cleanPhone, passwordHash, role, cleanAddress, staffPermissions]
      );
      await audit.recordInTransaction(tx, {
        actorUserId: actorUserId ?? (role === 'customer' ? user.id : null),
        action: 'user.created', entityType: 'user', entityId: user.id,
        details: { role, permissions: staffPermissions }
      });
      return user;
    });
  }

  async function createUserWithSession({ name, email, phone, passwordHash, address = '', tokenHash, csrfToken, expiresAt } = {}) {
    const cleanName = String(name || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPhone = String(phone || '').trim();
    const cleanAddress = String(address || '').trim();
    if (cleanName.length < 2 || cleanName.length > 120) throw new TypeError('A valid user name is required');
    const emailParts = cleanEmail.split('@');
    if (emailParts.length !== 2 || !emailParts[0] || !emailParts[1].includes('.') || [...cleanEmail].some(char => char.charCodeAt(0) <= 32) || cleanEmail.length > 254) throw new TypeError('A valid email is required');
    if (!cleanPhone || cleanPhone.length > 32) throw new TypeError('A valid phone is required');
    if (typeof passwordHash !== 'string' || passwordHash.length < 20 || passwordHash.length > 512) throw new TypeError('A password hash is required');
    if (cleanAddress.length > 1000) throw new TypeError('Address is too long');
    if (typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/i.test(tokenHash)) throw new TypeError('A SHA-256 session token hash is required');
    if (typeof csrfToken !== 'string' || csrfToken.length < 24 || csrfToken.length > 256) throw new TypeError('A CSRF token is required');
    const expiry = new Date(expiresAt);
    if (!Number.isFinite(expiry.getTime()) || expiry.getTime() <= Date.now()) throw new TypeError('A future session expiry is required');
    return database.transaction(async tx => {
      const user = await tx.one(
        "INSERT INTO aza_app.users (name,email,phone,password_hash,role,address) VALUES ($1,$2,$3,$4,'customer',$5) RETURNING id,name,email,phone,role,address,balance,active,created_at",
        [cleanName, cleanEmail, cleanPhone, passwordHash, cleanAddress]
      );
      const session = await tx.one(
        'INSERT INTO aza_app.sessions (token_hash,csrf_token,user_id,expires_at) VALUES ($1,$2,$3,$4) RETURNING token_hash,user_id,expires_at,created_at',
        [tokenHash.toLowerCase(), csrfToken, user.id, expiry.toISOString()]
      );
      await audit.recordInTransaction(tx, {
        actorUserId: user.id, action: 'user.created', entityType: 'user', entityId: user.id,
        details: { role: 'customer', sessionCreated: true }
      });
      return { user, session };
    });
  }

  async function getUserByEmail(email) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail) return null;
    return database.one(
      'SELECT id,name,email,phone,password_hash,role,permissions,address,balance,active,created_at FROM aza_app.users WHERE lower(email)=lower($1) LIMIT 1',
      [cleanEmail]
    );
  }

  
  async function listCustomers({ query = '', limit = 100 } = {}) {
    const q = String(query || '').trim().slice(0, 120);
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 100)));
    return database.many(
      "SELECT id,name,email,phone,address,balance,active,created_at FROM aza_app.users WHERE role='customer' AND ($1='' OR name ILIKE $2 OR phone ILIKE $2 OR email ILIKE $2) ORDER BY name,id LIMIT $3",
      [q, '%' + q + '%', safeLimit]
    );
  }

async function getUserById(id) {
    const userId = Number(id);
    if (!Number.isSafeInteger(userId) || userId <= 0) return null;
    return database.one(
      'SELECT id,name,email,phone,role,address,balance,active,created_at FROM aza_app.users WHERE id=$1',
      [userId]
    );
  }

  async function updateProfile(id, { name, phone, address = '', actorUserId = null } = {}) {
    const userId = Number(id);
    const cleanName = String(name || '').trim();
    const cleanPhone = String(phone || '').trim();
    const cleanAddress = String(address || '').trim();
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new TypeError('A valid user ID is required');
    if (cleanName.length < 2 || cleanName.length > 120) throw new TypeError('A valid user name is required');
    if (!cleanPhone || cleanPhone.length > 32) throw new TypeError('A valid phone is required');
    if (cleanAddress.length > 1000) throw new TypeError('Address is too long');
    return database.transaction(async tx => {
      const user = await tx.one(
        'UPDATE aza_app.users SET name=$2,phone=$3,address=$4 WHERE id=$1 AND active=TRUE RETURNING id,name,email,phone,role,address,balance,active,created_at',
        [userId, cleanName, cleanPhone, cleanAddress]
      );
      if (!user) return null;
      await audit.recordInTransaction(tx, {
        actorUserId: actorUserId ?? userId,
        action: 'user.profile_updated', entityType: 'user', entityId: userId,
        details: { fields: ['name', 'phone', 'address'] }
      });
      return user;
    });
  }

  async function updatePasswordHash(id, passwordHash, actorUserId = null) {
    const userId = Number(id);
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new TypeError('A valid user ID is required');
    if (typeof passwordHash !== 'string' || passwordHash.length < 20 || passwordHash.length > 512) throw new TypeError('A password hash is required');
    return database.transaction(async tx => {
      const result = await tx.query(
        'UPDATE aza_app.users SET password_hash=$2 WHERE id=$1 AND active=TRUE',
        [userId, passwordHash]
      );
      if (result.rowCount === 1) {
        await audit.recordInTransaction(tx, {
          actorUserId: actorUserId ?? userId,
          action: 'user.password_changed', entityType: 'user', entityId: userId,
          details: { passwordChanged: true }
        });
      }
      return result.rowCount === 1;
    });
  }

  async function updatePasswordHashAndRevokeSessions(id, passwordHash, actorUserId = null) {
    const userId = Number(id);
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new TypeError('A valid user ID is required');
    if (typeof passwordHash !== 'string' || passwordHash.length < 20 || passwordHash.length > 512) throw new TypeError('A password hash is required');
    return database.transaction(async tx => {
      const result = await tx.query(
        'UPDATE aza_app.users SET password_hash=$2 WHERE id=$1 AND active=TRUE',
        [userId, passwordHash]
      );
      if (result.rowCount !== 1) return false;
      await tx.query('DELETE FROM aza_app.sessions WHERE user_id=$1', [userId]);
      await audit.recordInTransaction(tx, {
        actorUserId: actorUserId ?? userId, action: 'user.password_changed',
        entityType: 'user', entityId: userId, details: { passwordChanged: true, sessionsRevoked: true }
      });
      return true;
    });
  }

  async function listStaff({ query = '', limit = 100 } = {}) {
    const q = String(query || '').trim().slice(0, 120);
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 100)));
    return database.many(
      "SELECT id,name,email,phone,role,permissions,active,created_at FROM aza_app.users WHERE role IN ('staff','admin') AND ($1='' OR name ILIKE $2 OR email ILIKE $2 OR phone ILIKE $2) ORDER BY role DESC,name,id LIMIT $3",
      [q, '%' + q + '%', safeLimit]
    );
  }

  async function updateStaff(id, { name, phone, role, permissions, actorUserId } = {}) {
    const userId = Number(id), actorId = Number(actorUserId);
    const cleanName = String(name || '').trim(), cleanPhone = String(phone || '').trim();
    if (!Number.isSafeInteger(userId) || userId <= 0 || !Number.isSafeInteger(actorId) || actorId <= 0) throw new TypeError('Valid user and actor IDs are required');
    if (cleanName.length < 2 || cleanName.length > 120 || !cleanPhone || cleanPhone.length > 32) throw new TypeError('Valid employee name and phone are required');
    if (!['staff','admin'].includes(role)) throw new TypeError('Unsupported employee role');
    if (userId === actorId && role !== 'admin') throw new TypeError('You cannot change your own administrator role');
    return database.transaction(async tx => {
      await tx.query("SELECT id FROM aza_app.users WHERE role='admin' AND active=TRUE FOR UPDATE");
      const current = await tx.one("SELECT id,role,active FROM aza_app.users WHERE id=$1 FOR UPDATE", [userId]);
      if (!current || !['staff','admin'].includes(current.role) || !current.active) return null;
      if (current.role === 'admin' && role !== 'admin') {
        const admins = await tx.many("SELECT id FROM aza_app.users WHERE role='admin' AND active=TRUE FOR UPDATE");
        if (admins.length <= 1) throw new Error('LAST_ACTIVE_ADMIN');
      }
      const staffPermissions = role === 'staff' ? normalizePermissions(permissions) : [];
      const updated = await tx.one("UPDATE aza_app.users SET name=$2,phone=$3,role=$4,permissions=$5 WHERE id=$1 RETURNING id,name,email,phone,role,permissions,active,created_at", [userId,cleanName,cleanPhone,role,staffPermissions]);
      await audit.recordInTransaction(tx, { actorUserId: actorId, action: 'staff.updated', entityType: 'user', entityId: userId, details: { role, permissions: staffPermissions } });
      return updated;
    });
  }

  async function deactivateStaff(id, actorUserId) {
    const userId = Number(id), actorId = Number(actorUserId);
    if (!Number.isSafeInteger(userId) || userId <= 0 || !Number.isSafeInteger(actorId) || actorId <= 0) throw new TypeError('Valid user and actor IDs are required');
    if (userId === actorId) throw new TypeError('You cannot deactivate your own account');
    return database.transaction(async tx => {
      await tx.query("SELECT id FROM aza_app.users WHERE role='admin' AND active=TRUE FOR UPDATE");
      const current = await tx.one("SELECT id,role,active FROM aza_app.users WHERE id=$1 FOR UPDATE", [userId]);
      if (!current || !['staff','admin'].includes(current.role) || !current.active) return false;
      if (current.role === 'admin') {
        const admins = await tx.many("SELECT id FROM aza_app.users WHERE role='admin' AND active=TRUE FOR UPDATE");
        if (admins.length <= 1) throw new Error('LAST_ACTIVE_ADMIN');
      }
      await tx.query('UPDATE aza_app.users SET active=FALSE WHERE id=$1', [userId]);
      await tx.query('DELETE FROM aza_app.sessions WHERE user_id=$1', [userId]);
      await audit.recordInTransaction(tx, { actorUserId: actorId, action: 'staff.deactivated', entityType: 'user', entityId: userId, details: { previousRole: current.role, sessionsRevoked: true } });
      return true;
    });
  }

  async function createSession({ tokenHash, csrfToken, userId = null, expiresAt } = {}) {
    if (typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/i.test(tokenHash)) throw new TypeError('A SHA-256 session token hash is required');
    if (typeof csrfToken !== 'string' || csrfToken.length < 24 || csrfToken.length > 256) throw new TypeError('A CSRF token is required');
    const normalizedUserId = userId === null ? null : Number(userId);
    if (normalizedUserId !== null && (!Number.isSafeInteger(normalizedUserId) || normalizedUserId <= 0)) throw new TypeError('A valid user ID is required');
    const expiry = new Date(expiresAt);
    if (!Number.isFinite(expiry.getTime()) || expiry.getTime() <= Date.now()) throw new TypeError('A future session expiry is required');
    return database.one(
      'INSERT INTO aza_app.sessions (token_hash,csrf_token,user_id,expires_at) VALUES ($1,$2,$3,$4) RETURNING token_hash,user_id,expires_at,created_at',
      [tokenHash.toLowerCase(), csrfToken, normalizedUserId, expiry.toISOString()]
    );
  }

  async function getSession(tokenHash) {
    if (typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/i.test(tokenHash)) return null;
    return database.one(
      `SELECT s.token_hash,s.csrf_token,s.user_id,s.expires_at,s.created_at,
        u.name,u.email,u.phone,u.role,u.permissions,u.address,u.balance,u.active
       FROM aza_app.sessions s
       LEFT JOIN aza_app.users u ON u.id=s.user_id
       WHERE s.token_hash=$1 AND s.expires_at>NOW()
         AND (s.user_id IS NULL OR u.active=TRUE)`,
      [tokenHash.toLowerCase()]
    );
  }

  async function deleteSession(tokenHash) {
    if (typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/i.test(tokenHash)) return false;
    const result = await database.query('DELETE FROM aza_app.sessions WHERE token_hash=$1', [tokenHash.toLowerCase()]);
    return result.rowCount > 0;
  }

  async function deleteUserSessions(userId) {
    const normalizedUserId = Number(userId);
    if (!Number.isSafeInteger(normalizedUserId) || normalizedUserId <= 0) throw new TypeError('A valid user ID is required');
    const result = await database.query('DELETE FROM aza_app.sessions WHERE user_id=$1', [normalizedUserId]);
    return result.rowCount;
  }

  async function listUserSessions(userId) {
    const normalizedUserId = Number(userId);
    if (!Number.isSafeInteger(normalizedUserId) || normalizedUserId <= 0) throw new TypeError('A valid user ID is required');
    return database.many(
      'SELECT token_hash,created_at,expires_at FROM aza_app.sessions WHERE user_id=$1 AND expires_at>NOW() ORDER BY created_at DESC',
      [normalizedUserId]
    );
  }

  async function deleteOtherUserSessions(userId, keepTokenHash) {
    const normalizedUserId = Number(userId);
    if (!Number.isSafeInteger(normalizedUserId) || normalizedUserId <= 0) throw new TypeError('A valid user ID is required');
    if (typeof keepTokenHash !== 'string' || !/^[a-f0-9]{64}$/i.test(keepTokenHash)) throw new TypeError('A valid session token hash is required');
    const result = await database.query(
      'DELETE FROM aza_app.sessions WHERE user_id=$1 AND token_hash<>$2',
      [normalizedUserId, keepTokenHash.toLowerCase()]
    );
    return result.rowCount;
  }

  async function deleteExpiredSessions() {
    const result = await database.query('DELETE FROM aza_app.sessions WHERE expires_at<=NOW()');
    return result.rowCount;
  }

  return Object.freeze({
    createUser, createUserWithSession, getUserByEmail, getUserById, listCustomers, listStaff, updateStaff, deactivateStaff, updateProfile, updatePasswordHash, updatePasswordHashAndRevokeSessions,
    createSession, getSession, deleteSession, deleteUserSessions, listUserSessions, deleteOtherUserSessions, deleteExpiredSessions
  });
}

module.exports = { createUsersRepository };
