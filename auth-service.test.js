'use strict';

const assert = require('node:assert/strict');
const { createAuthService } = require('./auth-service');

async function main() {
  assert.throws(() => createAuthService(), /users repository/);
  const records = new Map();
  const sessions = new Map();
  const calls = [];
  let nextToken = 0;
  const users = {
    async createUser(input) {
      if (records.has(input.email)) {
        const error = new Error('duplicate');
        error.code = '23505';
        throw error;
      }
      const user = {
        id: records.size + 1, name: input.name, email: input.email, phone: input.phone,
        role: input.role || 'customer', permissions: input.permissions || [], address: input.address, balance: 0, active: true,
        password_hash: input.passwordHash
      };
      records.set(input.email, user);
      const { password_hash, ...safeUser } = user;
      return safeUser;
    },
    async createUserWithSession(input) {
      const user = await users.createUser(input);
      const session = {
        tokenHash: input.tokenHash, csrfToken: input.csrfToken, userId: user.id,
        expiresAt: input.expiresAt
      };
      await users.createSession(session);
      return { user, session };
    },
    async getUserByEmail(email) {
      calls.push(['getUserByEmail', email]);
      return records.get(email) || null;
    },
    async getUserById(id) {
      return [...records.values()].find(user => user.id === id) || null;
    },
    async createSession(session) {
      sessions.set(session.tokenHash, { ...session, user_id: session.userId, csrf_token: session.csrfToken, expires_at: session.expiresAt });
      return session;
    },
    async getSession(hash) {
      const session = sessions.get(hash);
      if (!session) return null;
      const user = [...records.values()].find(item => item.id === session.user_id);
      return { ...session, ...(user || {}) };
    },
    async deleteSession(hash) { return sessions.delete(hash); },
    async listUserSessions(userId) {
      return [...sessions.values()].filter(session => session.user_id === userId).map(session => ({ token_hash: session.tokenHash, created_at: '2026-12-09T10:00:00Z', expires_at: session.expiresAt }));
    },
    async deleteOtherUserSessions(userId, keepHash) {
      let removed = 0;
      for (const [hash, session] of sessions) if (session.user_id === userId && hash !== keepHash) { sessions.delete(hash); removed++; }
      return removed;
    },
    async deleteUserSessions(userId) {
      let removed = 0;
      for (const [hash, session] of sessions) {
        if (session.user_id === userId) { sessions.delete(hash); removed++; }
      }
      return removed;
    },
    async updatePasswordHash(id, hash) {
      const user = [...records.values()].find(item => item.id === id);
      if (!user) return false;
      user.password_hash = hash;
      return true;
    },
    async updatePasswordHashAndRevokeSessions(id, hash) {
      const updated = await users.updatePasswordHash(id, hash);
      if (updated) await users.deleteUserSessions(id);
      return updated;
    },
    async updateProfile(id, profile) { return { id, ...profile }; }
  };
  const hash = password => 'hash:' + password;
  const service = createAuthService({
    users,
    passwordHasher: hash,
    passwordVerifier: (password, stored) => stored === hash(password),
    tokenGenerator: () => 'token-' + (++nextToken) + '-'.repeat(30),
    tokenHasher: value => 'digest:' + value,
    now: () => new Date('2026-12-09T12:00:00.000Z')
  });

  const registered = await service.register({
    name: 'New Customer', email: 'new@example.com', phone: '+212611111111',
    password: 'a strong password 123'
  });
  assert.equal(registered.ok, true);
  assert.equal(registered.user.role, 'customer');
  assert.equal(Object.hasOwn(registered.user, 'password_hash'), false);
  assert.equal((await service.register({
    name: 'New Customer', email: 'new@example.com', phone: '+212611111111',
    password: 'a strong password 123'
  })).reason, 'email_exists');
  const staffAccount = await service.createStaff({
    name: 'Warehouse Staff', email: 'warehouse@example.com', phone: '+212600000002',
    role: 'staff', permissions: ['inventory.read','inventory.adjust'],
    password: 'warehouse password 123', actorUserId: 1
  });
  assert.deepEqual(staffAccount.permissions, ['inventory.read','inventory.adjust']);
  const staffLogin = await service.login({ email: 'warehouse@example.com', password: 'warehouse password 123' });
  assert.equal(staffLogin.ok, true);
  assert.deepEqual((await service.resolveSession(staffLogin.session.token)).user.permissions, ['inventory.read','inventory.adjust']);

  const guest = await service.createGuestSession();
  assert.ok(guest.token);
  assert.equal(guest.csrfToken.length > 0, true);
  assert.equal(sessions.get('digest:' + guest.token).user_id, null);

  records.set('customer@example.com', {
    id: 7, name: 'Customer', email: 'customer@example.com', phone: '+212600000000',
    role: 'customer', address: '', balance: 0, active: true, password_hash: hash('correct horse battery')
  });
  const denied = await service.login({ email: 'customer@example.com', password: 'wrong password' });
  assert.deepEqual(denied, { ok: false, reason: 'invalid_credentials' });
  assert.deepEqual(await service.login({ email: 'missing@example.com', password: 'wrong password' }), {
    ok: false, reason: 'invalid_credentials'
  });

  const loggedIn = await service.login({ email: ' CUSTOMER@example.com ', password: 'correct horse battery' });
  assert.equal(loggedIn.ok, true);
  assert.equal(loggedIn.user.id, 7);
  assert.equal(Object.hasOwn(loggedIn.user, 'password_hash'), false);
  const resolved = await service.resolveSession(loggedIn.session.token);
  assert.equal(resolved.user.id, 7);
  assert.equal(resolved.csrfToken, loggedIn.session.csrfToken);
  assert.equal(await service.resolveSession('short'), null);

  assert.equal(await service.changePassword(7, 'incorrect password', 'a new secure password'), false);
  assert.equal(await service.changePassword(7, 'correct horse battery', 'a new secure password'), true);
  assert.equal(await service.resolveSession(loggedIn.session.token), null, 'password changes revoke existing sessions');
  assert.equal(await service.login({ email: 'customer@example.com', password: 'a new secure password' }).then(result => result.ok), true);
  await assert.rejects(() => service.changePassword(7, 'x', 'short'), /12 and 256/);
  const secondLogin = await service.login({ email: 'customer@example.com', password: 'a new secure password' });
  const sessionRows = await service.listUserSessions(7, secondLogin.session.token);
  assert.equal(sessionRows.length, 2);
  assert.equal(sessionRows.some(row => row.current), true);
  assert.equal(Object.hasOwn(sessionRows[0], 'token_hash'), false, 'session tokens and hashes are never exposed');
  const extraLogin = await service.login({ email: 'customer@example.com', password: 'a new secure password' });
  assert.equal(await service.revokeOtherSessions(7, secondLogin.session.token), 2);
  assert.ok(await service.resolveSession(secondLogin.session.token));
  assert.equal(await service.resolveSession(extraLogin.session.token), null);
  const reset = await service.adminResetPassword(7, 'administrator reset password', 1);
  assert.deepEqual(reset, { changed: true, sessionsRevoked: true });
  assert.equal(await service.resolveSession(secondLogin.session.token), null);
  assert.equal((await service.login({ email: 'customer@example.com', password: 'administrator reset password' })).ok, true);
  await assert.rejects(() => service.adminResetPassword(7, 'short', 1), /12 and 256/);

  assert.equal(await service.logout(loggedIn.session.token), false);
  assert.equal(await service.resolveSession(loggedIn.session.token), null);
  assert.equal(await service.logout('short'), false);
  assert.equal((await service.updateProfile(7, { name: 'Updated', phone: '+212600000000' })).name, 'Updated');
  assert.ok(calls.some(call => call[0] === 'getUserByEmail' && call[1] === 'customer@example.com'));
  console.log('PASS PostgreSQL auth service tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
