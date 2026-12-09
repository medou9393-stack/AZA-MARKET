'use strict';

function createCatalogRepository(database) {
  if (!database || typeof database.many !== 'function' || typeof database.one !== 'function') {
    throw new TypeError('A PostgreSQL database adapter is required');
  }

  async function listCategories() {
    return database.many(
      'SELECT id, name_ar, name_fr, slug, icon, image, sort_order, active FROM aza_app.categories WHERE active = TRUE ORDER BY sort_order, id'
    );
  }

  async function listFeatured(limit = 8) {
    const safeLimit = Math.max(1, Math.min(24, Math.trunc(Number(limit) || 8)));
    return database.many(
      'SELECT p.*, c.name_ar AS category_name FROM aza_app.products p LEFT JOIN aza_app.categories c ON c.id = p.category_id WHERE p.active = TRUE ORDER BY p.id LIMIT $1',
      [safeLimit]
    );
  }

  async function searchProducts({ query = '', limit = 30 } = {}) {
    const q = String(query).trim().slice(0, 120);
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 30)));
    const pattern = `%${q}%`;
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
      'SELECT p.*, c.name_ar AS category_name FROM aza_app.products p LEFT JOIN aza_app.categories c ON c.id = p.category_id WHERE p.id = $1 AND p.active = TRUE',
      [productId]
    );
  }

  return Object.freeze({ listCategories, listFeatured, searchProducts, getActiveProduct });
}

module.exports = { createCatalogRepository };
