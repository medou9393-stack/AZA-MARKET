'use strict';

const assert = require('node:assert/strict');
const { createUsersRepository } = require('./users.repository');

async function main() {
  assert.throws(() => createUsersRepository(null), /adapter/);
  const calls = [];
  const db = {
    async one(sql, values = []) {
      calls.push({ method: 'one', sql, values });
      if (sql.includes('INSERT INTO aza_app.users')) return { id: 12, email: values[1], role: values[4] };
      if (sql.includes('lower(email)')) return { id: 12, email: values[0], password_hash: 'scrypt-hash' };
      if (sql.includes('FROM aza_app.users WHERE id=$1')) return { id: 12, name: 'Test User' };
      if (sql.includes('UPDATE aza_app.users SET name')) return { id: values[0], name: values[1] };
      if (sql.includes('INSERT INTO aza_app.sessions')) return { token_hash: values[0], user_id: values[2] };
      if (sql.includes('FROM aza_app.sessions')) return { token_hash: values[0], user_id: 12, active: true };
      return null;
    },
    async many(sql, values = []) { calls.push({ method: 'many', sql, values }); return []; },
    async query(sql, values = []) {
      calls.push({ method: 'query', sql, values });
      return { rowCount: 1, rows: [] };
    }
  };
  const repo = createUsersRepository(db);
  const created = await repo.createUser({
    name: '  Test User ', email: ' TEST@Example.COM ', phone: '+212600000000',
    passwordHash: 'scrypt-hash-with-sufficient-length', role: 'customer'
  });
  assert.equal(created.id, 12);
  assert.equal(calls[0].values[0], 'Test User');
  assert.equal(calls[0].values[1], 'test@example.com');
  assert.equal(calls[0].values[4], 'customer');
  assert.ok(!calls[0].sql.includes('test@example.com'), 'email is parameterized');

  await assert.rejects(() => repo.createUser({ name: 'x', email: 'bad', phone: '1', passwordHash: 'scrypt-hash-with-sufficient-length' }), /name|email/);
  await assert.rejects(() => repo.createUser({ name: 'Test', email: 'a@b.com', phone: '1', passwordHash: 'scrypt-hash-with-sufficient-length', role: 'owner' }), /role/);
  assert.equal((await repo.getUserByEmail(' TEST@Example.COM ')).id, 12);
  assert.equal((await repo.getUserById('12')).id, 12);
  assert.equal(await repo.getUserById('nope'), null);
  assert.equal((await repo.updateProfile(12, { name: 'New Name', phone: '+212600000000' })).name, 'New Name');
  assert.equal(await repo.updatePasswordHash(12, 'scrypt-hash-with-sufficient-length'), true);

  const tokenHash = 'a'.repeat(64);
  const expiry = new Date(Date.now() + 60_000).toISOString();
  await repo.createSession({ tokenHash, csrfToken: 'c'.repeat(32), userId: 12, expiresAt: expiry });
  assert.equal(calls.at(-1).values[0], tokenHash);
  assert.equal((await repo.getSession(tokenHash)).user_id, 12);
  assert.equal(await repo.deleteSession(tokenHash), true);
  assert.equal(await repo.deleteOtherUserSessions(12, tokenHash), 1);
  assert.equal(await repo.deleteExpiredSessions(), 1);

  await assert.rejects(() => repo.createSession({ tokenHash: 'raw-token', csrfToken: 'c'.repeat(32), expiresAt: expiry }), /SHA-256/);
  await assert.rejects(() => repo.createSession({ tokenHash, csrfToken: 'c'.repeat(32), expiresAt: 'invalid' }), /expiry/);
  assert.ok(calls.every(call => !call.sql.includes('Test User') && !call.sql.includes('test@example.com')), 'user data is parameterized');
  console.log('PASS PostgreSQL users and sessions repository tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
