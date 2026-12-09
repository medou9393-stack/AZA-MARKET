'use strict';

const assert = require('node:assert/strict');
const { createUsersRepository } = require('./users.repository');

async function main() {
  assert.throws(() => createUsersRepository(null), /adapter/);
  assert.throws(() => createUsersRepository({ one: async()=>null, many: async()=>[], query: async()=>({rowCount:0}) }), /adapter/);
  const calls = [];
  const auditRows = [];
  const db = {
    async one(sql, values = []) {
      calls.push({ method: 'one', sql, values });
      if (sql.includes('INSERT INTO aza_app.audit_log')) {
        const [actor_user_id, action, entity_type, entity_id, details, ip_address] = values;
        const row = { actor_user_id, action, entity_type, entity_id, details: JSON.parse(details), ip_address };
        auditRows.push(row); return row;
      }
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
    },
    async transaction(work) {
      return work({
        one: (sql, values) => db.one(sql, values),
        many: (sql, values) => db.many(sql, values),
        query: (sql, values) => db.query(sql, values)
      });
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
  assert.equal(auditRows[0].action, 'user.created');
  assert.equal(auditRows[0].entity_id, '12');
  assert.deepEqual(auditRows[0].details, { role: 'customer', permissions: [] });
  assert.ok(!calls[0].sql.includes('test@example.com'), 'email is parameterized');

  await repo.createUser({
    name: 'Warehouse Staff', email: 'warehouse@example.com', phone: '+212600000002',
    passwordHash: 'another-scrypt-hash-with-length', role: 'staff', permissions: ['inventory.read','inventory.adjust'], actorUserId: 1
  });
  const staffInsert = calls.find(call => call.sql.includes('INSERT INTO aza_app.users') && call.values[4] === 'staff');
  assert.deepEqual(staffInsert.values[6], ['inventory.read','inventory.adjust']);
  await assert.rejects(() => repo.createUser({
    name: 'Invalid Staff', email: 'invalid@example.com', phone: '+212600000003',
    passwordHash: 'another-scrypt-hash-with-length', role: 'staff', permissions: ['root.access'], actorUserId: 1
  }), /permission/);
  await repo.listStaff();
  assert.ok(calls.at(-1).sql.includes('permissions'), 'employee listing returns assigned permissions');
  await repo.getUserByEmail('warehouse@example.com');
  assert.ok(calls.at(-1).sql.includes('permissions'), 'login lookup returns assigned permissions');

  await assert.rejects(() => repo.createUser({ name: 'x', email: 'bad', phone: '1', passwordHash: 'scrypt-hash-with-sufficient-length' }), /name|email/);
  await assert.rejects(() => repo.createUser({ name: 'Test', email: 'a@b.com', phone: '1', passwordHash: 'scrypt-hash-with-sufficient-length', role: 'owner' }), /role/);
  assert.equal((await repo.getUserByEmail(' TEST@Example.COM ')).id, 12);
  assert.equal((await repo.getUserById('12')).id, 12);
  assert.equal(await repo.getUserById('nope'), null);
  assert.equal((await repo.updateProfile(12, { name: 'New Name', phone: '+212600000000' })).name, 'New Name');
  assert.equal(auditRows.at(-1).action, 'user.profile_updated');
  assert.deepEqual(auditRows.at(-1).details, { fields: ['name', 'phone', 'address'] });
  assert.equal(await repo.updatePasswordHash(12, 'scrypt-hash-with-sufficient-length'), true);
  assert.equal(auditRows.at(-1).action, 'user.password_changed');
  assert.deepEqual(auditRows.at(-1).details, { passwordChanged: true });
  assert.ok(auditRows.every(row => !JSON.stringify(row).includes('scrypt-hash')), 'audit never stores password hashes');

  const atomicTokenHash = 'b'.repeat(64);
  const atomic = await repo.createUserWithSession({
    name: 'Atomic User', email: 'atomic@example.com', phone: '+212600000001',
    passwordHash: 'scrypt-hash-with-sufficient-length',
    tokenHash: atomicTokenHash, csrfToken: 'd'.repeat(32),
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  });
  assert.equal(atomic.user.id, 12);
  assert.equal(atomic.session.token_hash, atomicTokenHash);
  assert.ok(calls.some(call => call.method === 'one' && call.sql.includes('INSERT INTO aza_app.sessions')));
  assert.equal(await repo.updatePasswordHashAndRevokeSessions(12, 'another-scrypt-hash-long-enough'), true);
  assert.ok(calls.some(call => call.method === 'query' && call.sql.includes('DELETE FROM aza_app.sessions WHERE user_id=$1')));
  assert.equal(auditRows.at(-1).action, 'user.password_changed');
  assert.deepEqual(auditRows.at(-1).details, { passwordChanged: true, sessionsRevoked: true });

  const tokenHash = 'a'.repeat(64);
  const expiry = new Date(Date.now() + 60_000).toISOString();
  await repo.createSession({ tokenHash, csrfToken: 'c'.repeat(32), userId: 12, expiresAt: expiry });
  assert.equal(calls.at(-1).values[0], tokenHash);
  assert.equal((await repo.getSession(tokenHash)).user_id, 12);
  await repo.listUserSessions(12);
  assert.ok(calls.at(-1).sql.includes('SELECT token_hash,created_at,expires_at'));
  assert.ok(calls.at(-1).sql.includes('expires_at>NOW()'), 'expired sessions are excluded');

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
