'use strict';

const assert = require('node:assert/strict');
const { createCatalogRepository } = require('./catalog.repository');

async function main() {
  assert.throws(() => createCatalogRepository(null), /adapter/);

  const calls = [];
  const db = {
    async many(sql, values = []) {
      calls.push({ method: 'many', sql, values });
      if (sql.includes('ILIKE') && sql.includes('barcode')) {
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
      return { id: values[0], name_ar: 'تفاح', active: true, category_name: 'فواكه', category_slug: 'fruits' };
    }
  };

  const repo = createCatalogRepository(db);
  await repo.listCategories();
  await repo.listFeatured(1000);
  const listing = await repo.listProducts({ query: 'تفاح', category: 'fruits', sort: 'price_asc', limit: 999 });
  assert.deepEqual(calls[2].values, ['%تفاح%', 'تفاح', 'fruits', 100], 'catalog filters use parameters and cap limits');
  assert.ok(calls[2].sql.includes('ORDER BY p.selling_price ASC, p.id ASC'), 'sort is selected from a safe allowlist');
  assert.ok(!calls[2].sql.includes('تفاح') && !calls[2].sql.includes('fruits'), 'user input is never interpolated into SQL');
  assert.deepEqual(listing, []);

  const invalidSortCallCount = calls.length;
  await repo.listProducts({ sort: 'p.id; DROP TABLE products', limit: 0 });
  assert.ok(calls[invalidSortCallCount].sql.includes('ORDER BY p.id ASC'), 'unknown sort falls back to featured');
  assert.deepEqual(calls[invalidSortCallCount].values, [100]);

  const products = await repo.searchProducts({ query: 'تفاح', limit: 900 });
  const found = await repo.getActiveProduct('4');
  const invalid = await repo.getActiveProduct('not-an-id');
  const related = await repo.getRelatedProducts(3, 4, 99);
  const invalidRelated = await repo.getRelatedProducts('bad', 4);

  assert.equal(calls[1].values[0], 24, 'featured limit is capped');
  assert.deepEqual(calls.find(call => call.sql.includes('barcode = $1')).values, ['تفاح', '%تفاح%', 500], 'search uses bound parameters and capped limit');
  assert.equal(products[0].available, 7.25);
  assert.equal(products[0].selling_price, 12.5);
  assert.equal(found.id, 4);
  assert.equal(found.category_slug, 'fruits');
  assert.equal(invalid, null);
  assert.deepEqual(related, []);
  assert.deepEqual(invalidRelated, []);
  assert.deepEqual(calls.at(-1).values, [3, 4, 12], 'related product limit is capped');
  assert.equal(calls.filter(call => call.method === 'one').length, 1);

  console.log('PASS PostgreSQL catalog repository tests');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
