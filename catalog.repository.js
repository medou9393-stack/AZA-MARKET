'use strict';

function createCatalogRepository(database) {
  if (!database || typeof database.many !== 'function' || typeof database.one !== 'function') {
    throw new TypeError('A PostgreSQL database adapter is required');
  }

  const sortColumns = Object.freeze({
    featured: 'p.id ASC',
    price_asc: 'p.selling_price ASC, p.id ASC',
    price_desc: 'p.selling_price DESC, p.id ASC',
    name: 'p.name_ar ASC, p.id ASC'
  });

  async function listCategories() {
    return database.many(
      'SELECT id, name_ar, name_fr, slug, icon, image, sort_order, active FROM aza_app.categories WHERE active = TRUE ORDER BY sort_order, id'
    );
  }

  async function listFeatured(limit = 8) {
    const safeLimit = Math.max(1, Math.min(24, Math.trunc(Number(limit) || 8)));
    return database.many(
      'SELECT p.*, c.name_ar AS category_name, c.slug AS category_slug FROM aza_app.products p LEFT JOIN aza_app.categories c ON c.id = p.category_id WHERE p.active = TRUE ORDER BY p.id LIMIT $1',
      [safeLimit]
    );
  }

  async function listProducts({ query = '', category = '', sort = 'featured', limit = 100 } = {}) {
    const q = String(query).trim().slice(0, 120);
    const categorySlug = String(category).trim().slice(0, 100);
    const safeSort = Object.prototype.hasOwnProperty.call(sortColumns, sort) ? sort : 'featured';
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 100)));
    const values = [];
    const where = ['p.active = TRUE'];
    if (q) {
      values.push('%' + q + '%');
      const index = values.length;
      where.push('(p.name_ar ILIKE $' + index + ' OR p.name_fr ILIKE $' + index + ' OR p.barcode = $' + (index + 1) + ' OR p.sku = $' + (index + 1) + ')');
      values.push(q);
    }
    if (categorySlug) {
      values.push(categorySlug);
      where.push('c.slug = $' + values.length);
    }
    values.push(safeLimit);
    return database.many(
      'SELECT p.*, c.name_ar AS category_name, c.slug AS category_slug FROM aza_app.products p LEFT JOIN aza_app.categories c ON c.id = p.category_id WHERE ' + where.join(' AND ') + ' ORDER BY ' + sortColumns[safeSort] + ' LIMIT $' + values.length,
      values
    );
  }

  async function searchProducts({ query = '', limit = 30 } = {}) {
    const q = String(query).trim().slice(0, 120);
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 30)));
    const pattern = '%' + q + '%';
    const rows = await database.many(
      'SELECT id, name_ar, name_fr, barcode, sku, selling_price, stock, reserved, unit, image FROM aza_app.products WHERE active = TRUE AND ($1 = \'\' OR name_ar ILIKE $2 OR name_fr ILIKE $2 OR barcode = $1 OR sku = $1) ORDER BY name_ar LIMIT $3',
      [q, pattern, safeLimit]
    );
    return rows.map(product => ({
      ...product,
      selling_price: Number(product.selling_price),
      stock: Number(product.stock),
      reserved: Number(product.reserved),
      available: Math.round((Number(product.stock) - Number(product.reserved) + Number.EPSILON) * 1000) / 1000
    }));
  }

  async function getActiveProduct(id) {
    const productId = Number(id);
    if (!Number.isSafeInteger(productId) || productId <= 0) return null;
    return database.one(
      'SELECT p.*, c.name_ar AS category_name, c.slug AS category_slug FROM aza_app.products p LEFT JOIN aza_app.categories c ON c.id = p.category_id WHERE p.id = $1 AND p.active = TRUE',
      [productId]
    );
  }

  async function getRelatedProducts(categoryId, excludedProductId, limit = 4) {
    const category = Number(categoryId);
    const excluded = Number(excludedProductId);
    if (!Number.isSafeInteger(category) || category <= 0 || !Number.isSafeInteger(excluded) || excluded <= 0) return [];
    const safeLimit = Math.max(1, Math.min(12, Math.trunc(Number(limit) || 4)));
    return database.many(
      'SELECT id, sku, name_ar, name_fr, selling_price, stock, reserved, unit, image, category_id FROM aza_app.products WHERE active = TRUE AND category_id = $1 AND id <> $2 ORDER BY id LIMIT $3',
      [category, excluded, safeLimit]
    );
  }

  return Object.freeze({ listCategories, listFeatured, listProducts, searchProducts, getActiveProduct, getRelatedProducts });
}

module.exports = { createCatalogRepository };
