'use strict';

function createAuditRepository(database) {
  if (!database || typeof database.one !== 'function' || typeof database.many !== 'function') {
    throw new TypeError('A PostgreSQL database adapter is required');
  }

  function positiveId(value, label) {
    if (value == null) return null;
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw Object.assign(new Error(`Invalid ${label}`), { status: 400 });
    }
    return id;
  }

  function safeDetails(value) {
    if (value == null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw Object.assign(new Error('Audit details must be an object'), { status: 400 });
    }
    const encoded = JSON.stringify(value);
    if (encoded.length > 10000) {
      throw Object.assign(new Error('Audit details are too large'), { status: 400 });
    }
    return JSON.parse(encoded);
  }

  function normalizeEvent(input = {}) {
    const actorUserId = positiveId(input.actorUserId ?? input.actor_user_id, 'actor user id');
    const action = String(input.action || '').trim();
    const entityType = String(input.entityType ?? input.entity_type ?? '').trim();
    const entityId = input.entityId == null ? null : String(input.entityId).trim();
    const details = safeDetails(input.details);
    const ipAddress = input.ipAddress == null ? null : String(input.ipAddress).trim();
    if (!action || action.length > 100 || !entityType || entityType.length > 80 ||
        (entityId != null && (!entityId || entityId.length > 120)) ||
        (ipAddress != null && ipAddress.length > 64)) {
      throw Object.assign(new Error('Invalid audit event'), { status: 400 });
    }
    return [actorUserId, action, entityType, entityId, JSON.stringify(details), ipAddress];
  }

  async function writeRecord(executor, input) {
    if (!executor || typeof executor.one !== 'function') {
      throw new TypeError('A PostgreSQL query executor is required');
    }
    return executor.one(
      `INSERT INTO aza_app.audit_log
       (actor_user_id,action,entity_type,entity_id,details,ip_address)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6)
       RETURNING id,actor_user_id,action,entity_type,entity_id,details,ip_address,created_at`,
      normalizeEvent(input)
    );
  }

  async function record(input = {}) {
    return writeRecord(database, input);
  }

  // Use this inside an existing transaction so the audit entry commits or
  // rolls back together with the business operation.
  async function recordInTransaction(transaction, input = {}) {
    return writeRecord(transaction, input);
  }

  async function list(options = {}) {
    const limitValue = options.limit == null ? 50 : Number(options.limit);
    if (!Number.isSafeInteger(limitValue) || limitValue < 1) {
      throw Object.assign(new Error('Invalid audit limit'), { status: 400 });
    }
    const limit = Math.min(limitValue, 200);
    const actorUserId = positiveId(options.actorUserId ?? options.actor_user_id, 'actor user id');
    const action = options.action == null ? null : String(options.action).trim();
    const entityType = options.entityType == null ? null : String(options.entityType).trim();
    const query = options.query == null ? '' : String(options.query).trim().slice(0, 120);
    if (action === '' || (action && action.length > 100) ||
        entityType === '' || (entityType && entityType.length > 80)) {
      throw Object.assign(new Error('Invalid audit filter'), { status: 400 });
    }
    return database.many(
      `SELECT a.id,a.actor_user_id,u.name AS actor_name,u.email AS actor_email,
              a.action,a.entity_type,a.entity_id,a.details,a.ip_address,a.created_at
       FROM aza_app.audit_log a
       LEFT JOIN aza_app.users u ON u.id=a.actor_user_id
       WHERE ($1::bigint IS NULL OR a.actor_user_id=$1)
         AND ($2::text IS NULL OR a.action=$2)
         AND ($3::text IS NULL OR a.entity_type=$3)
         AND ($4::text='' OR a.action ILIKE $5 OR a.entity_type ILIKE $5
              OR COALESCE(a.entity_id,'') ILIKE $5 OR COALESCE(u.name,'') ILIKE $5
              OR COALESCE(u.email,'') ILIKE $5)
       ORDER BY a.created_at DESC,a.id DESC
       LIMIT $6`,
      [actorUserId, action || null, entityType || null, query, '%' + query + '%', limit]
    );
  }

  return Object.freeze({ record, recordInTransaction, list });
}

module.exports = { createAuditRepository };
