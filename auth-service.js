'use strict';

const { hashPassword, verifyPassword, randomToken, sha256 } = require('./auth');

const SESSION_DAYS = 30;
const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 256;
const DUMMY_PASSWORD_HASH = '00'.repeat(16) + ':' + '00'.repeat(64);

function createAuthService({
  users,
  passwordHasher = hashPassword,
  passwordVerifier = verifyPassword,
  tokenGenerator = randomToken,
  tokenHasher = sha256,
  sessionDays = SESSION_DAYS,
  now = () => new Date()
} = {}) {
  const requiredMethods = ['createUserWithSession', 'getUserByEmail', 'getUserById', 'createSession', 'getSession', 'deleteSession', 'deleteUserSessions', 'updatePasswordHashAndRevokeSessions', 'updateProfile', 'listUserSessions', 'deleteOtherUserSessions', 'deleteUserSessions'];
  if (!users || requiredMethods.some(method => typeof users[method] !== 'function')) {
    throw new TypeError('A compatible users repository is required');
  }
  if (typeof passwordHasher !== 'function' || typeof passwordVerifier !== 'function' ||
      typeof tokenGenerator !== 'function' || typeof tokenHasher !== 'function') {
    throw new TypeError('Authentication primitives must be functions');
  }
  if (!Number.isFinite(sessionDays) || sessionDays < 1 || sessionDays > 365) {
    throw new TypeError('Session duration must be between 1 and 365 days');
  }

  function validatePassword(password) {
    if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
      throw new TypeError('Password must be between 12 and 256 characters');
    }
  }

  async function issueSession(userId = null) {
    const token = tokenGenerator(32);
    const csrfToken = tokenGenerator(24);
    const createdAt = now();
    const expiresAt = new Date(createdAt.getTime() + sessionDays * 86400000);
    await users.createSession({
      tokenHash: tokenHasher(token),
      csrfToken,
      userId,
      expiresAt: expiresAt.toISOString()
    });
    return Object.freeze({ token, csrfToken, expiresAt: expiresAt.toISOString() });
  }

  async function createGuestSession() {
    return issueSession(null);
  }

  async function register({ name, email, phone, address = '', password } = {}) {
    validatePassword(password);
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanName = String(name || '').trim();
    const cleanPhone = String(phone || '').trim();
    if (!cleanName || !cleanEmail || !cleanPhone) {
      return { ok: false, reason: 'invalid_registration' };
    }
    try {
      const token = tokenGenerator(32);
      const csrfToken = tokenGenerator(24);
      const expiresAt = new Date(now().getTime() + sessionDays * 86400000).toISOString();
      const created = await users.createUserWithSession({
        name: cleanName,
        email: cleanEmail,
        phone: cleanPhone,
        address,
        passwordHash: passwordHasher(password),
        tokenHash: tokenHasher(token),
        csrfToken,
        expiresAt
      });
      return {
        ok: true,
        user: created.user,
        session: Object.freeze({ token, csrfToken, expiresAt })
      };
    } catch (error) {
      if (error && error.code === '23505') return { ok: false, reason: 'email_exists' };
      throw error;
    }
  }

  async function login({ email, password } = {}) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || typeof password !== 'string' || !password || password.length > MAX_PASSWORD_LENGTH) {
      return { ok: false, reason: 'invalid_credentials' };
    }
    const user = await users.getUserByEmail(cleanEmail);
    // Run a password check for unknown users too, avoiding a distinct fast path.
    const validPassword = user
      ? passwordVerifier(password, user.password_hash)
      : passwordVerifier(password, DUMMY_PASSWORD_HASH);
    if (!user || !user.active || !validPassword) return { ok: false, reason: 'invalid_credentials' };
    const session = await issueSession(user.id);
    const { password_hash, ...safeUser } = user;
    return { ok: true, user: safeUser, session };
  }

  async function resolveSession(rawToken) {
    if (typeof rawToken !== 'string' || rawToken.length < 20 || rawToken.length > 256) return null;
    const session = await users.getSession(tokenHasher(rawToken));
    if (!session) return null;
    const user = session.user_id ? {
      id: session.user_id, name: session.name, email: session.email, phone: session.phone,
      role: session.role, permissions: session.permissions || [], address: session.address, balance: session.balance
    } : null;
    return {
      csrfToken: session.csrf_token,
      expiresAt: session.expires_at,
      user
    };
  }

  async function logout(rawToken) {
    if (typeof rawToken !== 'string' || rawToken.length < 20 || rawToken.length > 256) return false;
    return users.deleteSession(tokenHasher(rawToken));
  }

  async function updateProfile(userId, profile) {
    return users.updateProfile(userId, profile);
  }

  async function changePassword(userId, currentPassword, newPassword) {
    validatePassword(newPassword);
    if (typeof currentPassword !== 'string' || !currentPassword || currentPassword.length > MAX_PASSWORD_LENGTH) {
      return false;
    }
    const user = await users.getUserById(userId);
    if (!user || !user.active) return false;
    // Fetch the credential only through the email lookup, which is the repository's
    // intentionally restricted credential-bearing read.
    const credential = await users.getUserByEmail(user.email);
    if (!credential || !passwordVerifier(currentPassword, credential.password_hash)) return false;
    return users.updatePasswordHashAndRevokeSessions(userId, passwordHasher(newPassword));
  }

  async function listUserSessions(userId, currentRawToken = null) {
    const rows = await users.listUserSessions(userId);
    const currentHash = typeof currentRawToken === 'string' ? tokenHasher(currentRawToken) : null;
    return rows.map(row => ({
      current: Boolean(currentHash && row.token_hash === currentHash),
      createdAt: row.created_at,
      expiresAt: row.expires_at
    }));
  }

  async function revokeOtherSessions(userId, currentRawToken) {
    if (typeof currentRawToken !== 'string' || currentRawToken.length < 20 || currentRawToken.length > 256) {
      throw new TypeError('A valid current session is required');
    }
    return users.deleteOtherUserSessions(userId, tokenHasher(currentRawToken));
  }

  async function revokeAllSessions(userId, actorUserId) {
    const normalizedUserId = Number(userId), actorId = Number(actorUserId);
    if (!Number.isSafeInteger(normalizedUserId) || normalizedUserId <= 0 ||
        !Number.isSafeInteger(actorId) || actorId <= 0) throw new TypeError('Valid user and actor IDs are required');
    const removed = await users.deleteUserSessions(normalizedUserId);
    return { revoked: removed };
  }

  async function adminResetPassword(userId, newPassword, actorUserId) {
    validatePassword(newPassword);
    const normalizedUserId = Number(userId), actorId = Number(actorUserId);
    if (!Number.isSafeInteger(normalizedUserId) || normalizedUserId <= 0 ||
        !Number.isSafeInteger(actorId) || actorId <= 0) throw new TypeError('Valid user and actor IDs are required');
    const changed = await users.updatePasswordHashAndRevokeSessions(
      normalizedUserId, passwordHasher(newPassword), actorId
    );
    return { changed, sessionsRevoked: changed };
  }

  async function createStaff({ name, email, phone, role = 'staff', permissions, password, actorUserId } = {}) {
    validatePassword(password);
    if (!['staff','admin'].includes(role)) throw new TypeError('Unsupported employee role');
    if (!Number.isSafeInteger(Number(actorUserId)) || Number(actorUserId) <= 0) throw new TypeError('Administrator actor is required');
    return users.createUser({ name, email, phone, role, permissions, passwordHash: passwordHasher(password), actorUserId: Number(actorUserId) });
  }

  return Object.freeze({
    createStaff,
    createGuestSession,
    register,
    login,
    resolveSession,
    logout,
    updateProfile,
    changePassword,
    listUserSessions,
    revokeOtherSessions,
    revokeAllSessions,
    adminResetPassword
  });
}

module.exports = { createAuthService, MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH };
