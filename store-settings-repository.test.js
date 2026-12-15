'use strict';

const assert = require('node:assert/strict');
const { createStoreSettingsRepository } = require('./store-settings.repository');

async function main() {
  const calls = [];
  const saved = {
    id: 1, store_name: 'AZA MARKET', store_phone: '0600000000', store_address: 'Marrakech',
    invoice_footer: 'شكراً لكم', delivery_fee_per_600: '8', free_delivery_threshold: '300',
    delivery_enabled: true, pickup_enabled: true, notify_new_orders: true, notify_low_stock: true, default_low_stock_threshold: '4',
    updated_by: 7, updated_at: '2026-12-09T00:00:00Z'
  };
  const db = {
    async many() { return []; },
    async query(sql, values) { calls.push(['query', sql, values]); return { rowCount: 0 }; },
    async one(sql, values) {
      calls.push(['one', sql, values]);
      if (sql.includes('INSERT INTO aza_app.store_settings')) return { ...saved, store_name: values[0], store_phone: values[1], store_address: values[2], invoice_footer: values[3], delivery_fee_per_600: values[4], free_delivery_threshold: values[5], delivery_enabled: values[6], pickup_enabled: values[7], notify_new_orders: values[8], notify_low_stock: values[9], default_low_stock_threshold: values[10], updated_by: values[11] };
      if (sql.includes('INSERT INTO aza_app.audit_log')) return { id: 1, action: values[1] };
      if (sql.includes('SELECT id,store_name')) return saved;
      return null;
    },
    async transaction(work) {
      return work({
        one: async (sql, values) => {
          calls.push(['tx.one', sql, values]);
          if (sql.includes('INSERT INTO aza_app.store_settings')) return { ...saved, store_name: values[0], store_phone: values[1], store_address: values[2], invoice_footer: values[3], delivery_fee_per_600: values[4], free_delivery_threshold: values[5], delivery_enabled: values[6], pickup_enabled: values[7], notify_new_orders: values[8], notify_low_stock: values[9], default_low_stock_threshold: values[10], updated_by: values[11] };
          if (sql.includes('INSERT INTO aza_app.audit_log')) return { id: 1, action: values[1] };
          throw new Error('Unexpected SQL: ' + sql);
        }
      });
    }
  };
  const repo = createStoreSettingsRepository(db);
  assert.equal((await repo.getSettings()).store_name, 'AZA MARKET');
  const result = await repo.updateSettings({
    actorUserId: 7, store_name: 'AZA MARKET', store_phone: '0612345678',
    store_address: 'Marrakech', invoice_footer: 'شكراً لثقتكم',
    delivery_fee_per_600: 8, free_delivery_threshold: 300,
    delivery_enabled: true, pickup_enabled: true, notify_new_orders: true, notify_low_stock: false, default_low_stock_threshold: 4
  });
  assert.equal(result.delivery_fee_per_600, 8);
  assert.ok(calls.some(call => call[0] === 'tx.one' && call[1].includes('INSERT INTO aza_app.audit_log')),
    'settings update and audit entry share one transaction');
  await assert.rejects(repo.updateSettings({
    actorUserId: 7, store_name: 'AZA MARKET', store_phone: '', store_address: '',
    invoice_footer: '', delivery_fee_per_600: 8, free_delivery_threshold: null,
    delivery_enabled: false, pickup_enabled: false, notify_new_orders: true, notify_low_stock: true, default_low_stock_threshold: 5
  }), error => error.status === 400 && /At least one/.test(error.message));
  await assert.rejects(repo.updateSettings({
    actorUserId: 7, store_name: '', store_phone: '', store_address: '',
    invoice_footer: '', delivery_fee_per_600: -1, free_delivery_threshold: null,
    delivery_enabled: true, pickup_enabled: true, notify_new_orders: true, notify_low_stock: true, default_low_stock_threshold: 5
  }), error => error.status === 400);
  console.log('PASS central store settings repository tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
