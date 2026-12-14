'use strict';

const { createAuditRepository } = require('./audit.repository');

/** Administrative PostgreSQL catalog writes. Inventory quantities are changed only by inventory repositories. */
function createCatalogAdminRepository(database) {
  if (!database || typeof database.transaction !== 'function' ||
      typeof database.one !== 'function' || typeof database.many !== 'function') {
    throw new TypeError('A transactional PostgreSQL database adapter is required');
  }
  const audit = createAuditRepository(database);
  const fail = (message, status = 400) => Object.assign(new Error(message), { status });
  const text = (value, max, label, required = false) => {
    const result = String(value ?? '').trim();
    if (required && !result) throw fail(label + ' is required');
    if (result.length > max) throw fail(label + ' is too long');
    return result;
  };
  const positiveId = (value, label) => {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n <= 0) throw fail('Invalid ' + label);
    return n;
  };
  const money = (value, label) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 999999999) throw fail('Invalid ' + label);
    return Math.round((n + Number.EPSILON) * 100) / 100;
  };
  const slugValue = value => {
    const slug = text(value, 100, 'Slug', true).toLowerCase();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw fail('Slug must contain lowercase letters, numbers and hyphens');
    return slug;
  };
  const units = new Set(['piece', 'kg', 'gram', 'liter', 'box']);

  async function createCategory(input = {}) {
    const nameAr = text(input.nameAr ?? input.name_ar, 120, 'Arabic category name', true);
    const nameFr = text(input.nameFr ?? input.name_fr, 120, 'French category name');
    const slug = slugValue(input.slug);
    const icon = text(input.icon || '🛒', 24, 'Category icon');
    const image = text(input.image, 500, 'Category image');
    const sortOrder = Number(input.sortOrder ?? input.sort_order ?? 0);
    if (!Number.isSafeInteger(sortOrder) || Math.abs(sortOrder) > 100000) throw fail('Invalid category order');
    return database.transaction(async tx => {
      const row = await tx.one(
        'INSERT INTO aza_app.categories (name_ar,name_fr,slug,icon,image,sort_order,active) VALUES ($1,$2,$3,$4,$5,$6,TRUE) RETURNING id,name_ar,name_fr,slug,icon,image,sort_order,active',
        [nameAr, nameFr, slug, icon, image, sortOrder]
      );
      await audit.recordInTransaction(tx, { actorUserId: input.actorUserId ?? null, action: 'category.created', entityType: 'category', entityId: row.id, details: { slug, nameAr } });
      return row;
    });
  }

  async function updateCategory(categoryId, input = {}) {
    const key = positiveId(categoryId, 'category id');
    const fields = [];
    const values = [];
    const add = (column, value) => { values.push(value); fields.push(column + '=$' + values.length); };
    if (input.nameAr !== undefined || input.name_ar !== undefined) add('name_ar', text(input.nameAr ?? input.name_ar, 120, 'Arabic category name', true));
    if (input.nameFr !== undefined || input.name_fr !== undefined) add('name_fr', text(input.nameFr ?? input.name_fr, 120, 'French category name'));
    if (input.slug !== undefined) add('slug', slugValue(input.slug));
    if (input.icon !== undefined) add('icon', text(input.icon, 24, 'Category icon', true));
    if (input.image !== undefined) add('image', text(input.image, 500, 'Category image'));
    if (input.sortOrder !== undefined || input.sort_order !== undefined) {
      const n = Number(input.sortOrder ?? input.sort_order);
      if (!Number.isSafeInteger(n) || Math.abs(n) > 100000) throw fail('Invalid category order');
      add('sort_order', n);
    }
    if (!fields.length) throw fail('No category changes supplied');
    values.push(key);
    return database.transaction(async tx => {
      const row = await tx.one('UPDATE aza_app.categories SET ' + fields.join(',') + ' WHERE id=$' + values.length + ' RETURNING id,name_ar,name_fr,slug,icon,image,sort_order,active', values);
      if (!row) throw fail('Category not found', 404);
      await audit.recordInTransaction(tx, { actorUserId: input.actorUserId ?? null, action: 'category.updated', entityType: 'category', entityId: key, details: { changedFields: fields.map(x => x.split('=')[0]) } });
      return row;
    });
  }

  async function setCategoryActive(categoryId, active, input = {}) {
    const key = positiveId(categoryId, 'category id');
    if (typeof active !== 'boolean') throw fail('Category active state must be boolean');
    return database.transaction(async tx => {
      const row = await tx.one('UPDATE aza_app.categories SET active=$1 WHERE id=$2 RETURNING id,name_ar,active', [active, key]);
      if (!row) throw fail('Category not found', 404);
      await audit.recordInTransaction(tx, { actorUserId: input.actorUserId ?? null, action: active ? 'category.activated' : 'category.deactivated', entityType: 'category', entityId: key, details: { active } });
      return row;
    });
  }

  function productFields(input, partial = false) {
    const result = {};
    const defaults = { barcode: null, name_fr: '', description: '', category_id: null, image: '', purchase_price: 0, selling_price: 0, unit: 'piece', low_stock_threshold: 5, expiry_date: null };
    const pick = (keys, target, parser) => {
      const key = keys.find(k => input[k] !== undefined);
      if (key !== undefined) result[target] = parser(input[key]);
      else if (!partial && Object.prototype.hasOwnProperty.call(defaults, target)) result[target] = defaults[target];
      else if (!partial) throw fail(target + ' is required');
    };
    pick(['sku'], 'sku', v => text(v, 80, 'SKU', true));
    pick(['barcode'], 'barcode', v => text(v, 80, 'Barcode') || null);
    pick(['nameAr', 'name_ar'], 'name_ar', v => text(v, 180, 'Arabic product name', true));
    pick(['nameFr', 'name_fr'], 'name_fr', v => text(v, 180, 'French product name'));
    pick(['description'], 'description', v => text(v, 4000, 'Description'));
    pick(['categoryId', 'category_id'], 'category_id', v => v == null || v === '' ? null : positiveId(v, 'category id'));
    pick(['image'], 'image', v => text(v, 500, 'Product image'));
    pick(['purchasePrice', 'purchase_price'], 'purchase_price', v => money(v, 'purchase price'));
    pick(['sellingPrice', 'selling_price'], 'selling_price', v => money(v, 'selling price'));
    pick(['unit'], 'unit', v => { const s = text(v, 12, 'Unit', true); if (!units.has(s)) throw fail('Unsupported product unit'); return s; });
    pick(['lowStockThreshold', 'low_stock_threshold'], 'low_stock_threshold', v => {
      const n = Number(v); if (!Number.isFinite(n) || n < 0 || n > 999999999) throw fail('Invalid low stock threshold');
      return Math.round(n * 1000) / 1000;
    });
    pick(['expiryDate', 'expiry_date'], 'expiry_date', v => {
      if (v == null || v === '') return null;
      const s = String(v);
      const d = new Date(s + 'T00:00:00Z');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0,10) !== s) throw fail('Invalid expiry date');
      return s;
    });
    return result;
  }

  async function ensureCategory(tx, categoryId) {
    if (categoryId === null) return;
    const row = await tx.one('SELECT id FROM aza_app.categories WHERE id=$1 AND active=TRUE FOR KEY SHARE', [categoryId]);
    if (!row) throw fail('Active category not found', 404);
  }

  async function createProduct(input = {}) {
    const effectiveInput = { ...input };
    if (input.lowStockThreshold === undefined && input.low_stock_threshold === undefined) {
      const setting = await database.one(
        'SELECT default_low_stock_threshold FROM aza_app.store_settings WHERE id=1'
      );
      if (setting?.default_low_stock_threshold != null) {
        effectiveInput.low_stock_threshold = setting.default_low_stock_threshold;
      }
    }
    const fields = productFields(effectiveInput);
    return database.transaction(async tx => {
      await ensureCategory(tx, fields.category_id);
      const columns = Object.keys(fields);
      const values = columns.map(k => fields[k]);
      const placeholders = values.map((_, i) => '$' + (i + 1));
      const row = await tx.one(
        'INSERT INTO aza_app.products (' + columns.join(',') + ') VALUES (' + placeholders.join(',') + ') RETURNING id,sku,barcode,name_ar,name_fr,description,category_id,image,purchase_price,selling_price,stock,reserved,unit,low_stock_threshold,expiry_date,active',
        values
      );
      await audit.recordInTransaction(tx, { actorUserId: input.actorUserId ?? null, action: 'product.created', entityType: 'product', entityId: row.id, details: { sku: row.sku, nameAr: row.name_ar, categoryId: row.category_id } });
      return row;
    });
  }

  async function updateProduct(productId, input = {}) {
    const key = positiveId(productId, 'product id');
    const fields = productFields(input, true);
    const columns = Object.keys(fields);
    if (!columns.length) throw fail('No product changes supplied');
    return database.transaction(async tx => {
      if (fields.category_id !== undefined) await ensureCategory(tx, fields.category_id);
      if (fields.purchase_price !== undefined) {
        const current = await tx.one(
          'SELECT id,stock,purchase_price FROM aza_app.products WHERE id=$1 FOR UPDATE',
          [key]
        );
        if (!current) throw fail('Product not found', 404);
        if (Number(current.stock) > 0 && Number(current.purchase_price) !== fields.purchase_price) {
          throw fail('Purchase cost for existing stock must be changed through a received purchase, not product editing', 409);
        }
      }
      const values = columns.map(k => fields[k]);
      const assignments = columns.map((k, i) => k + '=$' + (i + 1));
      values.push(key);
      const row = await tx.one(
        'UPDATE aza_app.products SET ' + assignments.join(',') + ',updated_at=NOW() WHERE id=$' + values.length + ' RETURNING id,sku,barcode,name_ar,name_fr,description,category_id,image,purchase_price,selling_price,stock,reserved,unit,low_stock_threshold,expiry_date,active',
        values
      );
      if (!row) throw fail('Product not found', 404);
      await audit.recordInTransaction(tx, { actorUserId: input.actorUserId ?? null, action: 'product.updated', entityType: 'product', entityId: key, details: { changedFields: columns } });
      return row;
    });
  }

  async function setProductActive(productId, active, input = {}) {
    const key = positiveId(productId, 'product id');
    if (typeof active !== 'boolean') throw fail('Product active state must be boolean');
    return database.transaction(async tx => {
      const row = await tx.one('UPDATE aza_app.products SET active=$1,updated_at=NOW() WHERE id=$2 RETURNING id,sku,name_ar,active', [active, key]);
      if (!row) throw fail('Product not found', 404);
      await audit.recordInTransaction(tx, { actorUserId: input.actorUserId ?? null, action: active ? 'product.activated' : 'product.deactivated', entityType: 'product', entityId: key, details: { active } });
      return row;
    });
  }

  async function listCategories({ includeInactive = true } = {}) {
    return database.many(
      'SELECT id,name_ar,name_fr,slug,icon,image,sort_order,active FROM aza_app.categories WHERE ($1::boolean OR active=TRUE) ORDER BY sort_order,name_ar,id',
      [includeInactive === true]
    );
  }

  async function listProducts({ query = '', categoryId = null, active = null, limit = 100 } = {}) {
    const q = text(query, 120, 'Search query');
    const category = categoryId == null || categoryId === '' ? null : positiveId(categoryId, 'category id');
    if (active !== null && typeof active !== 'boolean') throw fail('Invalid active filter');
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 100)));
    return database.many(
      'SELECT p.id,p.sku,p.barcode,p.name_ar,p.name_fr,p.category_id,c.name_ar AS category_name,p.purchase_price,p.selling_price,p.stock,p.reserved,p.unit,p.low_stock_threshold,p.expiry_date,p.active FROM aza_app.products p LEFT JOIN aza_app.categories c ON c.id=p.category_id WHERE ($1=\'\' OR p.name_ar ILIKE $2 OR p.name_fr ILIKE $2 OR p.sku=$1 OR p.barcode=$1) AND ($3::bigint IS NULL OR p.category_id=$3) AND ($4::boolean IS NULL OR p.active=$4) ORDER BY p.name_ar LIMIT $5',
      [q, '%' + q + '%', category, active, safeLimit]
    );
  }

  async function getProduct(productId) {
    const key = positiveId(productId, 'product id');
    return database.one(
      'SELECT p.*,c.name_ar AS category_name FROM aza_app.products p LEFT JOIN aza_app.categories c ON c.id=p.category_id WHERE p.id=$1',
      [key]
    );
  }

  return Object.freeze({ createCategory, updateCategory, setCategoryActive, createProduct, updateProduct, setProductActive, listCategories, listProducts, getProduct });
}

module.exports = { createCatalogAdminRepository };
