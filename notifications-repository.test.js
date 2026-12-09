'use strict';

const assert = require('node:assert/strict');
const { createNotificationsRepository } = require('./notifications.repository');

function fakeDatabase() {
  const rows = [];
  let nextId = 1;
  return {
    rows,
    async one(sql, values) {
      if (sql.includes('INSERT INTO aza_app.notifications')) {
        const [user_id, order_id, type, title, message] = values;
        const row = { id: nextId++, user_id, order_id, type, title, message, read: false, created_at: new Date().toISOString() };
        rows.push(row);
        return row;
      }
      if (sql.includes('COUNT(*)::int AS count')) {
        return { count: rows.filter(item => item.user_id === values[0] && !item.read).length };
      }
      if (sql.includes('UPDATE aza_app.notifications SET read=TRUE WHERE id=')) {
        const row = rows.find(item => item.id === values[0] && item.user_id === values[1]);
        if (!row) return null;
        row.read = true;
        return { id: row.id, user_id: row.user_id, read: true };
      }
      throw new Error('Unexpected one query: ' + sql);
    },
    async many(sql, values) {
      const [userId, unreadOnly, limit] = values;
      return rows.filter(row => row.user_id === userId && (!unreadOnly || !row.read))
        .sort((a, b) => b.id - a.id).slice(0, limit);
    },
    async query(sql, values) {
      let count = 0;
      for (const row of rows) {
        if (row.user_id === values[0] && !row.read) {
          row.read = true;
          count++;
        }
      }
      return { rowCount: count };
    }
  };
}

async function main() {
  assert.throws(() => createNotificationsRepository({}), /adapter/);
  const db = fakeDatabase();
  const repo = createNotificationsRepository(db);
  const first = await repo.createNotification({
    userId: 7, orderId: 12, type: 'order', title: 'تحديث الطلب', message: 'طلبك واجد'
  });
  await repo.createNotification({
    userId: 8, type: 'system', title: 'تنبيه', message: 'رسالة خاصة بمستخدم آخر'
  });
  await repo.createNotification({
    userId: 7, type: 'payment', title: 'الأداء', message: 'تم تسجيل الأداء'
  });
  assert.equal((await repo.listNotifications(7)).length, 2);
  assert.equal(await repo.countUnread(7), 2);
  assert.equal(await repo.countUnread(8), 1);
  assert.equal((await repo.listNotifications(7, { unreadOnly: true })).length, 2);
  assert.equal((await repo.listNotifications(7, { limit: 1000 })).length, 2);
  await assert.rejects(repo.markRead(first.id, 8), error => error.status === 404);
  assert.equal((await repo.markRead(first.id, 7)).read, true);
  assert.equal((await repo.listNotifications(7, { unreadOnly: true })).length, 1);
  assert.deepEqual(await repo.markAllRead(7), { updated: 1 });
  assert.equal((await repo.listNotifications(7, { unreadOnly: true })).length, 0);
  assert.equal(await repo.countUnread(7), 0);
  await assert.rejects(repo.createNotification({ userId: 7, title: '', message: 'x' }), error => error.status === 400);
  await assert.rejects(repo.createNotification({ userId: 7, type: 'unknown', title: 'x', message: 'y' }), error => error.status === 400);
  await assert.rejects(repo.listNotifications(0), error => error.status === 400);
  await assert.rejects(repo.markRead(1, 0), error => error.status === 400);
  console.log('PASS PostgreSQL notifications repository tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
