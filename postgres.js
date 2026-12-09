'use strict';

/**
 * Small async PostgreSQL boundary.
 *
 * The pool is injected by the caller so importing this module never opens a
 * connection or requires production credentials. Domain repositories must
 * use parameterized PostgreSQL SQL ($1, $2, ...).
 */
function createPostgresDatabase(pool) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool with connect() is required');
  }

  async function query(text, values = []) {
    if (typeof text !== 'string' || !text.trim()) throw new TypeError('SQL text is required');
    const result = await pool.query(text, values);
    return result;
  }

  async function one(text, values = []) {
    const result = await query(text, values);
    return result.rows[0] || null;
  }

  async function many(text, values = []) {
    const result = await query(text, values);
    return result.rows;
  }

  async function transaction(work, options = {}) {
    if (typeof work !== 'function') throw new TypeError('Transaction callback is required');
    const client = await pool.connect();
    let began = false;
    try {
      await client.query('BEGIN');
      began = true;
      if (options.isolationLevel) {
        const allowed = new Set(['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']);
        if (!allowed.has(options.isolationLevel)) throw new TypeError('Unsupported transaction isolation level');
        await client.query(`SET TRANSACTION ISOLATION LEVEL ${options.isolationLevel}`);
      }

      const tx = {
        query: async (text, values = []) => {
          if (typeof text !== 'string' || !text.trim()) throw new TypeError('SQL text is required');
          return client.query(text, values);
        },
        one: async (text, values = []) => {
          const result = await tx.query(text, values);
          return result.rows[0] || null;
        },
        many: async (text, values = []) => {
          const result = await tx.query(text, values);
          return result.rows;
        }
      };

      const value = await work(tx);
      await client.query('COMMIT');
      began = false;
      return value;
    } catch (error) {
      if (began) {
        try { await client.query('ROLLBACK'); }
        catch (rollbackError) { error.rollbackError = rollbackError; }
      }
      throw error;
    } finally {
      client.release();
    }
  }

  return Object.freeze({ query, one, many, transaction });
}

module.exports = { createPostgresDatabase };
