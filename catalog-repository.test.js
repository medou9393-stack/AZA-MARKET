'use strict';

const assert = require('node:assert/strict');
const { createCatalogRepository } = require('./catalog.repository');

async function main() {
  assert.throws(() => createCatalogRepository(null), /adapter/);

  const calls = [];
  const db = {
    async many(sql, values = []) {
      calls.push({ method: 'many', sql, values });
      if (sql.includes('ILIKE')) {
        return [{
          id: 4, name_ar: 'تفاح', name_fr: 'Pommes', barcode: '6110000000042',
          sku: 'APL-4', selling_price: '12.50', stock: '9.500', reserved: '2.250',
          unit: 'kg', image: ''
        }];
      }
      return [];
    },
    async one(sql, values = []) {
      calls.push({ method: 'one', sql, values });
      return { id: values[0], name_ar: 'تفاح', active: true };
    }
  };

  const repo = createCatalogRepository(db);
  await repo.listCategories();
  await repo.listFeatured(1000);
  const products = await repo.searchProducts({ query: 'تفاح', limit: 900 });
  const found = await repo.getActiveProduct('4');
  const invalid = await repo.getActiveProduct('not-an-id');

  assert.equal(calls[0].method, 'many');
  assert.equal(calls[1].values[0], 24, 'featured limit is capped');
  assert.deepEqual(calls[2].values, ['تفاح', '%تفاح%', 500], 'search uses bound parameters and capped limit');
  assert.equal(products[0].available, 7.25);
  assert.equal(products[0].selling_price, 12.5);
  assert.equal(found.id, 4);
  assert.equal(invalid, null);
  assert.equal(calls.filter(call => call.method === 'one').length, 1);
  assert.ok(calls.every(call => !call.sql.includes('تفاح')), 'user search text is never interpolated into SQL');

  console.log('PASS PostgreSQL catalog repository tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
