'use strict';

function createPostgresStorefrontRouter({ express, catalog, storeSettings, coupons } = {}) {
  if (!express || typeof express.Router !== 'function') throw new TypeError('Express is required');
  if (!catalog || ['listCategories', 'listFeatured', 'listProducts', 'getActiveProduct', 'getRelatedProducts', 'searchProducts']
    .some(method => typeof catalog[method] !== 'function')) {
    throw new TypeError('A complete PostgreSQL catalog repository is required');
  }
  if (!storeSettings || typeof storeSettings.getSettings !== 'function') {
    throw new TypeError('A store settings repository is required');
  }

  const router = express.Router();
  const asyncRoute = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
  const setStoreLocals = async (req, res) => {
    const categories = await catalog.listCategories();
    res.locals = res.locals || {};
    res.locals.categories = categories;
    res.locals.currentPath = req.path;
    return categories;
  };

  router.get('/', asyncRoute(async (req, res) => {
    const [categories, featured, offers] = await Promise.all([
      catalog.listCategories(), catalog.listFeatured(8),
      coupons && typeof coupons.listActiveOffers === 'function' ? coupons.listActiveOffers({ limit: 6 }) : []
    ]);
    res.locals = res.locals || {};
    res.locals.categories = categories;
    res.locals.currentPath = req.path;
    return res.render('home', { title: 'AZA MARKET | تسوق يومك بثقة', categories, featured, offers });
  }));

  router.get('/cart', (req, res) => res.render('cart', { title: 'سلة التسوق', user: req.user || null }));

  // Expose only checkout fields; internal preferences and audit metadata stay private.
  router.get('/api/store-settings', asyncRoute(async (_req, res) => {
    const settings = await storeSettings.getSettings();
    return res.json({
      delivery_fee_per_600: Number(settings.delivery_fee_per_600),
      free_delivery_threshold: settings.free_delivery_threshold == null ? null : Number(settings.free_delivery_threshold),
      delivery_enabled: settings.delivery_enabled === true,
      pickup_enabled: settings.pickup_enabled === true
    });
  }));

  router.get('/products', asyncRoute(async (req, res) => {
    const q = String(req.query?.q || '').trim().slice(0, 120);
    const category = String(req.query?.category || '').trim().slice(0, 100);
    const sort = String(req.query?.sort || 'featured');
    const categories = await setStoreLocals(req, res);
    const products = await catalog.listProducts({ query: q, category, sort, limit: 100 });
    return res.render('products', { title: q ? 'بحث: ' + q : 'جميع المنتجات', categories, products, q, category, sort });
  }));

  router.get('/products/:id', asyncRoute(async (req, res, next) => {
    await setStoreLocals(req, res);
    const product = await catalog.getActiveProduct(req.params.id);
    if (!product) return next();
    const related = product.category_id ? await catalog.getRelatedProducts(product.category_id, product.id, 4) : [];
    return res.render('product', { title: product.name_ar, product, related });
  }));

  router.get('/api/products', asyncRoute(async (req, res) => {
    const q = String(req.query?.q || '').trim().slice(0, 120);
    const limit = req.query?.all === '1' ? 500 : 30;
    return res.json(await catalog.searchProducts({ query: q, limit }));
  }));

  return router;
}

module.exports = { createPostgresStorefrontRouter };
