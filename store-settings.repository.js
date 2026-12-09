'use strict';

const { createAuditRepository } = require('./audit.repository');

function createStoreSettingsRepository(database) {
  if (!database || typeof database.transaction !== 'function' ||
      typeof database.one !== 'function') {
    throw new TypeError('A transactional PostgreSQL database adapter is required');
  }
  const audit = createAuditRepository(database);
  const fail = message => Object.assign(new Error(message), { status: 400 });
  const text = (value, max, label) => {
    const result = String(value ?? '').trim();
    if (result.length > max) throw fail(label + ' is too long');
    return result;
  };
  const amount = (value, label, max = 999999999) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > max) throw fail('Invalid ' + label);
    return Math.round((n + Number.EPSILON) * 100) / 100;
  };

  async function getSettings() {
    await database.query(
      'INSERT INTO aza_app.store_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING'
    );
    return database.one(
      'SELECT id,store_name,store_phone,store_address,invoice_footer,delivery_fee_per_600,free_delivery_threshold,delivery_enabled,pickup_enabled,notify_new_orders,notify_low_stock,default_low_stock_threshold,updated_by,updated_at FROM aza_app.store_settings WHERE id=1'
    );
  }

  async function updateSettings(input = {}) {
    const actorUserId = Number(input.actorUserId);
    if (!Number.isSafeInteger(actorUserId) || actorUserId <= 0) throw fail('Invalid actor user id');
    const storeName = text(input.store_name, 120, 'Store name');
    const storePhone = text(input.store_phone, 40, 'Store phone');
    const storeAddress = text(input.store_address, 300, 'Store address');
    const invoiceFooter = text(input.invoice_footer, 240, 'Invoice footer');
    if (!storeName) throw fail('Store name is required');
    const deliveryFee = amount(input.delivery_fee_per_600, 'delivery fee');
    const freeThreshold = input.free_delivery_threshold == null || input.free_delivery_threshold === ''
      ? null : amount(input.free_delivery_threshold, 'free delivery threshold');
    const lowStockThreshold = amount(input.default_low_stock_threshold, 'default low stock threshold', 999999999);
    if (typeof input.delivery_enabled !== 'boolean' || typeof input.pickup_enabled !== 'boolean' || typeof input.notify_new_orders !== 'boolean' || typeof input.notify_low_stock !== 'boolean') {
      throw fail('Delivery and pickup switches must be boolean');
    }
    if (!input.delivery_enabled && !input.pickup_enabled) {
      throw fail('At least one fulfillment method must remain enabled');
    }

    return database.transaction(async tx => {
      const row = await tx.one(
        `INSERT INTO aza_app.store_settings
         (id,store_name,store_phone,store_address,invoice_footer,delivery_fee_per_600,
          free_delivery_threshold,delivery_enabled,pickup_enabled,notify_new_orders,notify_low_stock,default_low_stock_threshold,updated_by,updated_at)
         VALUES (1,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
         ON CONFLICT (id) DO UPDATE SET
          store_name=EXCLUDED.store_name,store_phone=EXCLUDED.store_phone,
          store_address=EXCLUDED.store_address,invoice_footer=EXCLUDED.invoice_footer,
          delivery_fee_per_600=EXCLUDED.delivery_fee_per_600,
          free_delivery_threshold=EXCLUDED.free_delivery_threshold,
          delivery_enabled=EXCLUDED.delivery_enabled,pickup_enabled=EXCLUDED.pickup_enabled,
          notify_new_orders=EXCLUDED.notify_new_orders,notify_low_stock=EXCLUDED.notify_low_stock,
          default_low_stock_threshold=EXCLUDED.default_low_stock_threshold,
          updated_by=EXCLUDED.updated_by,updated_at=NOW()
         RETURNING id,store_name,store_phone,store_address,invoice_footer,delivery_fee_per_600,
          free_delivery_threshold,delivery_enabled,pickup_enabled,notify_new_orders,notify_low_stock,default_low_stock_threshold,updated_by,updated_at`,
        [storeName,storePhone,storeAddress,invoiceFooter,deliveryFee,freeThreshold,
          input.delivery_enabled,input.pickup_enabled,input.notify_new_orders,input.notify_low_stock,lowStockThreshold,actorUserId]
      );
      await audit.recordInTransaction(tx, {
        actorUserId, action: 'store.settings_updated', entityType: 'store_settings', entityId: '1',
        details: {
          deliveryEnabled: input.delivery_enabled, pickupEnabled: input.pickup_enabled,
          notifyNewOrders: input.notify_new_orders, notifyLowStock: input.notify_low_stock,
          deliveryFeePer600: deliveryFee, freeDeliveryThreshold: freeThreshold,
          defaultLowStockThreshold: lowStockThreshold
        }
      });
      return row;
    });
  }

  return Object.freeze({ getSettings, updateSettings });
}

module.exports = { createStoreSettingsRepository };
