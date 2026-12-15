'use strict';

function createNotificationsRepository(database) {
  if (!database || typeof database.one !== 'function' ||
      typeof database.many !== 'function' || typeof database.query !== 'function') {
    throw new TypeError('A PostgreSQL database adapter is required');
  }

  function validUserId(value) {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw Object.assign(new Error('Invalid user id'), { status: 400 });
    }
    return id;
  }

  function validLimit(value) {
    const limit = value == null ? 30 : Number(value);
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw Object.assign(new Error('Invalid notification limit'), { status: 400 });
    }
    return Math.min(limit, 100);
  }

  async function createNotification(input = {}) {
    const userId = validUserId(input.userId ?? input.user_id);
    const title = String(input.title || '').trim();
    const message = String(input.message || '').trim();
    const type = String(input.type || 'order').trim();
    const orderId = input.orderId ?? input.order_id ?? null;
    if (!title || title.length > 160 || !message || message.length > 1000 ||
        !['order', 'payment', 'stock', 'system'].includes(type)) {
      throw Object.assign(new Error('Invalid notification content'), { status: 400 });
    }
    let cleanOrderId = null;
    if (orderId != null) {
      cleanOrderId = Number(orderId);
      if (!Number.isSafeInteger(cleanOrderId) || cleanOrderId <= 0) {
        throw Object.assign(new Error('Invalid order id'), { status: 400 });
      }
    }
    return database.one(
      `INSERT INTO aza_app.notifications (user_id,order_id,type,title,message)
       VALUES ($1,$2,$3,$4,$5)
       RETURNING id,user_id,order_id,type,title,message,read,created_at`,
      [userId, cleanOrderId, type, title, message]
    );
  }

  async function listNotifications(userId, options = {}) {
    const id = validUserId(userId);
    const limit = validLimit(options.limit);
    const unreadOnly = options.unreadOnly === true;
    return database.many(
      `SELECT id,user_id,order_id,type,title,message,read,created_at
       FROM aza_app.notifications
       WHERE user_id=$1 AND ($2::boolean = FALSE OR read=FALSE)
       ORDER BY created_at DESC,id DESC
       LIMIT $3`,
      [id, unreadOnly, limit]
    );
  }


  async function countUnread(userId) {
    const id = validUserId(userId);
    const row = await database.one(
      'SELECT COUNT(*)::int AS count FROM aza_app.notifications WHERE user_id=$1 AND read=FALSE',
      [id]
    );
    return Number(row?.count || 0);
  }

  async function markRead(notificationId, userId) {
    const id = Number(notificationId);
    const ownerId = validUserId(userId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw Object.assign(new Error('Invalid notification id'), { status: 400 });
    }
    const updated = await database.one(
      'UPDATE aza_app.notifications SET read=TRUE WHERE id=$1 AND user_id=$2 RETURNING id,user_id,read',
      [id, ownerId]
    );
    if (!updated) throw Object.assign(new Error('Notification not found'), { status: 404 });
    return updated;
  }

  async function markAllRead(userId) {
    const ownerId = validUserId(userId);
    const result = await database.query(
      'UPDATE aza_app.notifications SET read=TRUE WHERE user_id=$1 AND read=FALSE',
      [ownerId]
    );
    return { updated: Number(result.rowCount || 0) };
  }

  return Object.freeze({ createNotification, listNotifications, countUnread, markRead, markAllRead });
}

module.exports = { createNotificationsRepository };
