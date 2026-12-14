'use strict';

const assert = require('node:assert/strict');
const { createCatalogAdminRepository } = require('./catalog-admin.repository');

function fakeDatabase() {
  const state = { categories: [], products: [], audits: [] };
  let nextCategory = 1, nextProduct = 1, nextAudit = 1;
  const db = {
    async one(sql, values = []) {
      if (sql.includes('FROM aza_app.store_settings')) return { default_low_stock_threshold: '3.5' };
      if (sql.includes('FROM aza_app.products p LEFT JOIN')) return state.products.find(p => p.id === Number(values[0])) || null;
      throw new Error('Unexpected database.one: ' + sql);
    },
    async many(sql, values = []) {
      if (sql.includes('FROM aza_app.products p LEFT JOIN')) return state.products.slice(0, values[4] || 100);
      if (sql.includes('FROM aza_app.categories')) return state.categories.filter(x => values[0] || x.active);
      throw new Error('Unexpected database.many: ' + sql);
    },
    async transaction(work) {
      const snapshot = structuredClone(state);
      const tx = {
        async one(sql, values = []) {
          if (sql.startsWith('INSERT INTO aza_app.categories')) {
            const [name_ar,name_fr,slug,icon,image,sort_order] = values;
            const row = { id: nextCategory++, name_ar,name_fr,slug,icon,image,sort_order,active:true };
            state.categories.push(row); return row;
          }
          if (sql.startsWith('UPDATE aza_app.categories SET')) {
            if (sql.includes('WHERE id=$1 RETURNING')) {
              const row = state.categories.find(x => x.id === Number(values[0]));
              if (!row) return null;
              row.active = values[0]; return row;
            }
            const row = state.categories.find(x => x.id === Number(values.at(-1)));
            if (!row) return null;
            const set = sql.slice(sql.indexOf(' SET ') + 5, sql.indexOf(' WHERE ')).split(',');
            set.forEach((part, i) => { const column = part.split('=')[0]; row[column] = values[i]; });
            return row;
          }
          if (sql.startsWith('SELECT id,stock,purchase_price FROM aza_app.products')) {
            return state.products.find(x => x.id === Number(values[0])) || null;
          }
          if (sql.startsWith('SELECT id FROM aza_app.categories')) {
            return state.categories.find(x => x.id === Number(values[0]) && x.active) || null;
          }
          if (sql.startsWith('INSERT INTO aza_app.products')) {
            const cols = sql.slice(sql.indexOf('(')+1,sql.indexOf(')')).split(',');
            const row = { id: nextProduct++, stock: 0, reserved: 0, active: true };
            cols.forEach((column,i) => row[column] = values[i]);
            state.products.push(row); return row;
          }
          if (sql.startsWith('UPDATE aza_app.products SET')) {
            const row = state.products.find(x => x.id === Number(values.at(-1)));
            if (!row) return null;
            const set = sql.slice(sql.indexOf(' SET ') + 5, sql.indexOf(' WHERE ')).replace(/,updated_at=NOW\(\)/,'').split(',');
            set.forEach((part,i) => { const column = part.split('=')[0]; row[column] = values[i]; });
            return row;
          }
          if (sql.startsWith('INSERT INTO aza_app.audit_log')) {
            const row = { id: nextAudit++, action: values[1], entity_type: values[2], entity_id: values[3], details: JSON.parse(values[4]) };
            state.audits.push(row); return row;
          }
          throw new Error('Unexpected tx.one: ' + sql);
        },
        async many(sql, values = []) { return db.many(sql, values); },
        async query() { return { rowCount: 1 }; }
      };
      try { return await work(tx); }
      catch (error) { Object.assign(state, snapshot); throw error; }
    }
  };
  return { ...db, state };
}

async function main() {
  const db = fakeDatabase();
  const repo = createCatalogAdminRepository(db);
  assert.throws(() => createCatalogAdminRepository({}), /transactional/);

  const category = await repo.createCategory({ nameAr: 'فواكه', slug: 'fruits', actorUserId: 4 });
  assert.equal(category.name_ar, 'فواكه');
  assert.equal(db.state.audits.at(-1).action, 'category.created');
  const renamed = await repo.updateCategory(category.id, { nameAr: 'الفواكه', sortOrder: 2, actorUserId: 4 });
  assert.equal(renamed.name_ar, 'الفواكه');
  await repo.setCategoryActive(category.id, false, { actorUserId: 4 });
  assert.equal((await repo.listCategories({ includeInactive: false })).length, 0);
  assert.equal((await repo.listCategories({ includeInactive: true })).length, 1);
  await assert.rejects(repo.createCategory({ nameAr: 'خطأ', slug: 'Bad Slug' }), /Slug/);

  await repo.setCategoryActive(category.id, true, { actorUserId: 4 });
  const product = await repo.createProduct({
    sku: 'APL-001', nameAr: 'تفاح', categoryId: category.id,
    purchasePrice: 5.25, sellingPrice: 8.5, actorUserId: 4
  });
  assert.equal(product.barcode, null);
  assert.equal(product.stock, 0, 'catalog creation never bypasses inventory movements');
  assert.equal(product.low_stock_threshold, 3.5, 'new products inherit the central low-stock default');
  assert.equal(db.state.audits.at(-1).action, 'product.created');
  const changed = await repo.updateProduct(product.id, { sellingPrice: 9, actorUserId: 4 });
  assert.equal(changed.selling_price, 9);
  db.state.products[0].stock = 4;
  await assert.rejects(
    repo.updateProduct(product.id, { purchasePrice: 6, actorUserId: 4 }),
    error => error.status === 409
  );
  assert.equal(db.state.products[0].purchase_price, 5.25, 'editing a product cannot rewrite the valuation of existing stock');
  const unchangedCost = await repo.updateProduct(product.id, { purchasePrice: 5.25, sellingPrice: 9.5 });
  assert.equal(unchangedCost.purchase_price, 5.25, 'saving an unchanged cost does not block unrelated product edits');
  await repo.setProductActive(product.id, false, { actorUserId: 4 });
  assert.equal(db.state.audits.at(-1).action, 'product.deactivated');
  await assert.rejects(repo.createProduct({ sku: 'BAD', nameAr: 'منتج', unit: 'invalid' }), /unit/i);
  await assert.rejects(repo.createProduct({ sku: 'BAD2', nameAr: 'منتج', expiryDate: '2026-02-31' }), /expiry date/i);
  await assert.rejects(repo.updateProduct(product.id, { stock: 999 }), /No product changes/);
  assert.equal(db.state.products[0].stock, 4, 'product edits never alter inventory quantity');
  console.log('PASS PostgreSQL catalog administration repository tests');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
