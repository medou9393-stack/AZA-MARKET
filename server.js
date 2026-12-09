'use strict';

// Minimal .env loader so local and production use the same configuration.
const fs = require('fs');
const path = require('path');
if (fs.existsSync(path.join(__dirname, '.env'))) {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^["']|["']$/g, '');
  }
}

const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const multer = require('multer');
const { createMultipartCsrfOriginGuard } = require('./multipart-csrf');
const { db, transaction, backup, dailyBackupIfNeeded, UPLOAD_DIR, BACKUP_DIR } = require('./database');
const { saveImage, getImage, isS3Configured, publicBaseUrl } = require('./storage');
const { hashPassword, verifyPassword, randomToken, sha256 } = require('./auth');
const commerce = require('./commerce');
const { qrDataUrl, developmentSecret } = require('./qr');
const reports = require('./reports');
const { mad, num, date, datetime, unitLabels, statusLabels, categoryLabels, orderRef, receiptRef } = require('./format');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const isProduction = process.env.NODE_ENV === 'production';
const SESSION_DAYS = 30;
const extraImageOrigins = [];
try { if (publicBaseUrl) extraImageOrigins.push(new URL(publicBaseUrl).origin); } catch (_) { console.warn('Invalid S3_PUBLIC_BASE_URL'); }

app.set('view engine', 'ejs');
app.set('views', __dirname);
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(helmet({
  frameguard: false,
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:', ...extraImageOrigins],
      fontSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      upgradeInsecureRequests: isProduction ? [] : null
    }
  },
  crossOriginResourcePolicy: { policy: 'cross-origin' }
}));
app.use(compression());
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: isProduction ? '7d' : 0 }));
// Serve only explicitly allowlisted browser assets stored at the repository root.
const rootBrowserAssets = {
  '/css/app.css': 'css/app.css',
  '/manifest.webmanifest': 'manifest.webmanifest',
  '/sw.js': 'sw.js',
  '/icons/aza-market.svg': 'icons/aza-market.svg',
  '/js/store.js': 'store.js',
  '/js/admin.js': 'admin.js',
  '/js/jsqr.js': 'jsqr.js',
  '/images/hero-groceries.jpg': 'hero-groceries.jpg',
  '/images/category-fruits.jpg': 'category-fruits.jpg',
  '/images/category-vegetables.jpg': 'category-vegetables.jpg',
  '/images/category-dairy.jpg': 'category-dairy.jpg',
  '/images/category-bakery.jpg': 'category-bakery.jpg',
  '/images/category-pantry.jpg': 'category-pantry.jpg',
  '/images/category-meat.jpg': 'category-meat.jpg',
  '/images/category-drinks.jpg': 'category-drinks.jpg'
};
for (const [url, filename] of Object.entries(rootBrowserAssets)) {
  app.get(url, (_req, res) => res.sendFile(path.join(__dirname, filename), {
    maxAge: isProduction ? '7d' : 0
  }));
}
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '7d', dotfiles: 'deny' }));

app.get('/health', (_req, res) => {
  try {
    db.prepare('SELECT 1 AS ok').get();
    res.json({ status: 'ok', service: 'aza-market', storage: isS3Configured ? 's3' : 'local', time: new Date().toISOString() });
  } catch (_) {
    res.status(503).json({ status: 'error', service: 'aza-market' });
  }
});
app.get('/health/ready', (_req, res) => {
  try {
    const required = ['users','products','orders','order_items','sales','stock_movements'];
    required.forEach(table => db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get());
    res.json({ status: 'ready' });
  } catch (_) {
    res.status(503).json({ status: 'not_ready' });
  }
});
app.get('/media/{*key}', asyncRoute(async (req, res) => {
  const image = await getImage(req.params.key);
  if (!image) return res.status(404).send('Image not found');
  res.setHeader('Cache-Control', 'public,max-age=31536000,immutable');
  res.type(image.contentType).send(image.body);
}));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) return cb(new Error('صيغة الصورة غير مدعومة'));
    cb(null, true);
  }
});

function asyncRoute(fn) { return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next); }

function createSession(userId = null) {
  const token = randomToken(32);
  const csrf = randomToken(24);
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  db.prepare('INSERT INTO sessions (token_hash,csrf_token,user_id,expires_at) VALUES (?,?,?,?)').run(sha256(token), csrf, userId, expires);
  return { token, csrf, csrf_token: csrf, expires };
}

app.use((req, res, next) => {
  let session;
  const cookie = req.cookies?.aza_session;
  const token = String(req.headers.cookie || '').split(';').map(v => v.trim()).find(v => v.startsWith('aza_session='))?.slice(12);
  if (token) {
    session = db.prepare(`SELECT s.*,u.name,u.email,u.phone,u.role,u.address,u.active,u.balance
      FROM sessions s LEFT JOIN users u ON u.id=s.user_id WHERE s.token_hash=?`).get(sha256(token));
    if (session) session.rawToken = token;
    if (session && session.expires_at < new Date().toISOString()) {
      db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha256(token));
      session = null;
    }
    if (session?.user_id && !session.active) session = null;
  }
  if (!session) {
    session = createSession();
    res.cookie('aza_session', session.token, {
      httpOnly: true, sameSite: 'lax', secure: isProduction || req.secure,
      maxAge: SESSION_DAYS * 86400000, path: '/'
    });
  }
  req.session = session;
  req.user = session.user_id ? {
    id: session.user_id, name: session.name, email: session.email, phone: session.phone,
    role: session.role, address: session.address, balance: session.balance
  } : null;
  res.locals.user = req.user;
  res.locals.unreadNotifications = req.user ? db.prepare('SELECT COUNT(*) AS count FROM notifications WHERE user_id=? AND read=0').get(req.user.id).count : 0;
  res.locals.csrfToken = session.csrf_token;
  res.locals.categories = db.prepare('SELECT * FROM categories WHERE active=1 ORDER BY sort_order').all();
  res.locals.statusLabels = statusLabels;
  res.locals.unitLabels = unitLabels;
  res.locals.categoryLabels = categoryLabels;
  res.locals.mad = mad;
  res.locals.num = num;
  res.locals.date = date;
  res.locals.datetime = datetime;
  res.locals.orderRef = orderRef;
  res.locals.receiptRef = receiptRef;
  res.locals.currentPath = req.path;
  res.locals.query = req.query;
  res.locals.appName = 'AZA MARKET';
  if (Math.random() < 0.01) db.prepare("DELETE FROM sessions WHERE expires_at<datetime('now')").run();
  next();
});

function checkCsrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const supplied = req.get('x-csrf-token') || req.body?._csrf || req.query?._csrf;
  if (!supplied || supplied !== req.session.csrf_token) return res.status(403).send('رمز الحماية غير صالح. حدّث الصفحة وحاول مجدداً.');
  if (req.get('origin') && req.get('origin') !== 'null') {
    try {
      const origin = new URL(req.get('origin'));
      const forwardedHost = req.get('x-forwarded-host') || req.get('host');
      // Proxies may rewrite Host/port; CSRF token remains the primary protection.
      if (origin.host !== forwardedHost && origin.hostname !== req.hostname) return res.status(403).send('مصدر الطلب غير مسموح');
    } catch (_) { return res.status(403).send('مصدر الطلب غير صالح'); }
  }
  next();
}
const multipartCsrfOriginGuard = createMultipartCsrfOriginGuard();

function csrf(req, res, next) {
  // Reject cross-origin multipart requests before multer buffers uploaded files.
  // The session CSRF token is checked again after multer parses the form.
  const multipart = String(req.get('content-type') || '').toLowerCase().startsWith('multipart/form-data');
  const productUpload = req.path === '/admin/products' || /^\/admin\/products\/[0-9]+\/edit$/.test(req.path);
  if (multipart && productUpload) return multipartCsrfOriginGuard(req, res, next);
  return checkCsrf(req, res, next);
}
app.use(csrf);

function requireAuth(req, res, next) {
  if (!req.user) return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  next();
}
function requireStaff(req, res, next) {
  if (!req.user) return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  if (!['admin', 'staff'].includes(req.user.role)) return res.status(403).render('error', { title: 'غير مسموح', message: 'هذه الصفحة مخصصة لفريق المتجر فقط.' });
  next();
}
function requireAdmin(req, res, next) {
  if (!req.user) return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  if (req.user.role !== 'admin') return res.status(403).render('error', { title: 'غير مسموح', message: 'هذه العملية تتطلب صلاحية المدير.' });
  next();
}

const authAttempts = new Map();
function authRateLimit(req, res, next) {
  const key = req.ip;
  const now = Date.now();
  const record = authAttempts.get(key) || { count: 0, reset: now + 15 * 60000 };
  if (record.reset < now) { record.count = 0; record.reset = now + 15 * 60000; }
  record.count++;
  authAttempts.set(key, record);
  if (record.count > 15) return res.status(429).render('error', { title: 'محاولات كثيرة', message: 'يرجى الانتظار 15 دقيقة قبل المحاولة مجدداً.' });
  next();
}

function loginUser(req, res, user) {
  const old = sha256(req.session.rawToken || req.session.token);
  db.prepare('DELETE FROM sessions WHERE token_hash=?').run(old);
  const session = createSession(user.id);
  res.cookie('aza_session', session.token, {
    httpOnly: true, sameSite: 'lax', secure: isProduction || req.secure,
    maxAge: SESSION_DAYS * 86400000, path: '/'
  });
  req.session = session;
  req.user = user;
}

// ---------- Public storefront ----------
app.get('/', asyncRoute(async (req, res) => {
  const featured = db.prepare(`SELECT p.*,c.name_ar AS category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id
    WHERE p.active=1 ORDER BY p.id LIMIT 8`).all();
  res.render('home', { title: 'AZA MARKET | تسوق يومك بثقة', featured });
}));

app.get('/products', (req, res) => {
  const q = String(req.query.q || '').trim();
  const category = String(req.query.category || '');
  const sort = String(req.query.sort || 'featured');
  const clauses = ['p.active=1'];
  const params = [];
  if (q) { clauses.push('(p.name_ar LIKE ? OR p.name_fr LIKE ? OR p.barcode LIKE ? OR p.sku LIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`); }
  if (category) { clauses.push('c.slug=?'); params.push(category); }
  const order = sort === 'price_asc' ? 'p.selling_price ASC' : sort === 'price_desc' ? 'p.selling_price DESC' : sort === 'name' ? 'p.name_ar ASC' : 'p.id ASC';
  const products = db.prepare(`SELECT p.*,c.name_ar AS category_name,c.slug AS category_slug FROM products p
    LEFT JOIN categories c ON c.id=p.category_id WHERE ${clauses.join(' AND ')} ORDER BY ${order} LIMIT 100`).all(...params);
  res.render('products', { title: q ? `بحث: ${q}` : 'جميع المنتجات', products, q, category, sort });
});

app.get('/products/:id', (req, res, next) => {
  const product = db.prepare(`SELECT p.*,c.name_ar AS category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id
    WHERE p.id=? AND p.active=1`).get(req.params.id);
  if (!product) return next();
  const related = db.prepare(`SELECT * FROM products WHERE category_id=? AND id!=? AND active=1 LIMIT 4`).all(product.category_id, product.id);
  res.render('product', { title: product.name_ar, product, related });
});

app.get('/cart', (req, res) => res.render('cart', { title: 'سلة التسوق' }));
app.get('/track', (req, res) => res.render('track', { title: 'تتبع الطلب', order: null, error: null }));
app.post('/track', authRateLimit, (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE order_number=? AND phone=?').get(String(req.body.order_number || '').trim(), String(req.body.phone || '').trim());
  if (!order) return res.render('track', { title: 'تتبع الطلب', order: null, error: 'لم نعثر على طلب بهذه المعلومات.' });
  const events = db.prepare('SELECT * FROM order_events WHERE order_id=? ORDER BY id').all(order.id);
  const items = db.prepare('SELECT name_snapshot,quantity_ordered,quantity_actual,unit_snapshot FROM order_items WHERE order_id=?').all(order.id);
  res.render('track', { title: 'تتبع الطلب', order, items, events, error: null });
});

app.get('/login', (req, res) => res.render('login', { title: 'تسجيل الدخول', error: null, next: req.query.next || '/account' }));
app.post('/login', authRateLimit, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE email=? AND active=1').get(String(req.body.email || '').trim().toLowerCase());
  if (!user || !verifyPassword(req.body.password || '', user.password_hash)) {
    return res.status(401).render('login', { title: 'تسجيل الدخول', error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة.', next: req.body.next || '/account' });
  }
  loginUser(req, res, user);
  let target = String(req.body.next || '/account');
  if (target === '/account' && ['admin','staff'].includes(user.role)) target = '/admin';
  res.redirect(target.startsWith('/') && !target.startsWith('//') ? target : '/account');
});

app.get('/register', (req, res) => res.render('register', { title: 'إنشاء حساب', error: null }));
app.post('/register', authRateLimit, (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const phone = String(req.body.phone || '').replace(/[\s-]/g, '');
  const password = String(req.body.password || '');
  const address = String(req.body.address || '').trim();
  let error = null;
  if (name.length < 2) error = 'الاسم الكامل مطلوب.';
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) error = 'البريد الإلكتروني غير صحيح.';
  else if (!/^(\+212|0)[5-7]\d{8}$/.test(phone)) error = 'رقم الهاتف المغربي غير صحيح.';
  else if (password.length < 8) error = 'كلمة المرور يجب أن تحتوي على 8 أحرف على الأقل.';
  if (error) return res.status(400).render('register', { title: 'إنشاء حساب', error });
  try {
    const result = db.prepare(`INSERT INTO users (name,email,phone,password_hash,role,address) VALUES (?,?,?,?,'customer',?)`)
      .run(name, email, phone, hashPassword(password), address);
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(result.lastInsertRowid);
    loginUser(req, res, user);
    res.redirect('/account');
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return res.status(409).render('register', { title: 'إنشاء حساب', error: 'هذا البريد الإلكتروني مسجل بالفعل.' });
    throw e;
  }
});

app.post('/logout', (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha256(req.session.rawToken || req.session.token));
  res.clearCookie('aza_session');
  res.redirect('/');
});

app.get('/account', requireAuth, (req, res) => {
  const orders = db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY id DESC').all(req.user.id);
  const payments = db.prepare('SELECT * FROM customer_payments WHERE customer_id=? ORDER BY id DESC LIMIT 20').all(req.user.id);
  const notifications = db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 20').all(req.user.id);
  res.render('account', { title: 'حسابي', orders, payments, notifications });
});
app.post('/account/notifications/read', requireAuth, (req, res) => {
  db.prepare('UPDATE notifications SET read=1 WHERE user_id=?').run(req.user.id);
  res.redirect('/account#notifications');
});
app.post('/account/profile', requireAuth, (req, res) => {
  const name = String(req.body.name || '').trim();
  const phone = String(req.body.phone || '').replace(/[\s-]/g, '');
  const address = String(req.body.address || '').trim();
  if (name.length < 2 || !/^(\+212|0)[5-7]\d{8}$/.test(phone)) return res.redirect('/account?error=invalid');
  db.prepare('UPDATE users SET name=?,phone=?,address=? WHERE id=?').run(name, phone, address, req.user.id);
  res.redirect('/account?updated=1');
});
app.post('/account/password', requireAuth, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  const next = String(req.body.new_password || '');
  if (!verifyPassword(req.body.current_password || '', user.password_hash)) return res.redirect('/account?error=current_password');
  if (next.length < 8) return res.redirect('/account?error=weak_password');
  db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPassword(next), user.id);
  db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(user.id, sha256(req.session.rawToken || req.session.token));
  res.redirect('/account?password_updated=1');
});
app.get('/account/orders/:id', requireAuth, asyncRoute(async (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!order) return res.status(404).render('error', { title: 'الطلب غير موجود', message: 'لا يمكنك الوصول إلى هذا الطلب.' });
  const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(order.id);
  const events = db.prepare('SELECT * FROM order_events WHERE order_id=? ORDER BY id').all(order.id);
  const qr = order.qr_token ? await qrDataUrl(order.qr_token) : null;
  res.render('order', { title: `الطلب ${order.order_number}`, order, items, events, qr });
}));
app.post('/account/orders/:id/cancel', requireAuth, (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!order) return res.status(404).send('الطلب غير موجود');
  try { commerce.cancelOrder(order.id, req.user.name, 'إلغاء من العميل'); res.redirect(`/account/orders/${order.id}?cancelled=1`); }
  catch (e) { res.redirect(`/account/orders/${order.id}?error=${encodeURIComponent(e.message)}`); }
});

app.post('/account/orders/:id/final-price', requireAuth, (req, res) => {
  const orderId = Number(req.params.id);
  const approved = req.body.decision === 'approve';
  if (!['approve', 'reject'].includes(req.body.decision)) return res.redirect(`/account/orders/${orderId}?error=${encodeURIComponent('اختيار غير صالح')}`);
  try {
    commerce.respondToFinalPrice(orderId, req.user.id, approved);
    res.redirect(`/account/orders/${orderId}?${approved ? 'approved=1' : 'cancelled=1'}`);
  } catch (e) {
    res.redirect(`/account/orders/${orderId}?error=${encodeURIComponent(e.message)}`);
  }
});

app.post('/api/orders', requireAuth, (req, res) => {
  const result = commerce.createOrder({
    user: req.user, customerName: req.body.customer_name, phone: req.body.phone,
    address: req.body.address, fulfillment: req.body.fulfillment, notes: req.body.notes, items: req.body.items
  });
  res.status(201).json(result);
});

app.get('/api/products', (req, res) => {
  const q = String(req.query.q || '').trim();
  const limit = req.query.all === '1' ? 500 : 30;
  const rows = db.prepare(`SELECT id,name_ar,name_fr,barcode,sku,selling_price,stock,reserved,unit,image FROM products
    WHERE active=1 AND (name_ar LIKE ? OR name_fr LIKE ? OR barcode=? OR sku=?) ORDER BY name_ar LIMIT ?`).all(`%${q}%`, `%${q}%`, q, q, limit);
  res.json(rows.map(p => ({ ...p, available: commerce.round(p.stock - p.reserved) })));
});

// ---------- Admin dashboard ----------
app.get('/admin', requireStaff, (req, res) => res.render('dashboard', { title: 'لوحة التحكم', data: reports.dashboard() }));
app.get('/admin/products', requireStaff, (req, res) => {
  const products = db.prepare(`SELECT p.*,c.name_ar AS category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id ORDER BY p.id DESC`).all();
  res.render('products', { title: 'المنتجات', products, error: req.query.error });
});
app.get('/admin/products/new', requireStaff, (req, res) => res.render('product-form', { title: 'إضافة منتج', product: null }));
app.get('/admin/products/:id/edit', requireStaff, (req, res) => {
  const product = db.prepare('SELECT * FROM products WHERE id=?').get(req.params.id);
  if (!product) return res.status(404).render('error', { title: 'غير موجود', message: 'المنتج غير موجود.' });
  res.render('product-form', { title: 'تعديل منتج', product });
});

function productFields(req) {
  const barcode = String(req.body.barcode || '').trim() || null;
  return {
    sku: String(req.body.sku || '').trim(), barcode,
    name_ar: String(req.body.name_ar || '').trim(), name_fr: String(req.body.name_fr || '').trim(),
    description: String(req.body.description || '').trim(), category_id: Number(req.body.category_id) || null,
    purchase_price: Number(req.body.purchase_price), selling_price: Number(req.body.selling_price),
    stock: Number(req.body.stock), unit: String(req.body.unit || 'piece'),
    low_stock_threshold: Number(req.body.low_stock_threshold), expiry_date: String(req.body.expiry_date || '') || null,
    active: req.body.active === '0' ? 0 : 1
  };
}
function validateProduct(f) {
  if (!f.sku || !f.name_ar || !['piece','kg','gram','liter','box'].includes(f.unit)) throw Object.assign(new Error('بيانات المنتج ناقصة'), { status: 400 });
  if (![f.purchase_price,f.selling_price,f.stock,f.low_stock_threshold].every(Number.isFinite) || f.purchase_price < 0 || f.selling_price < 0 || f.stock < 0 || f.low_stock_threshold < 0) throw Object.assign(new Error('قيم الأسعار والمخزون غير صحيحة'), { status: 400 });
}

app.post('/admin/products', requireStaff, upload.single('image'), checkCsrf, asyncRoute(async (req, res) => {
  try {
    const f = productFields(req); validateProduct(f);
    const image = req.file ? await saveImage(req.file) : (db.prepare('SELECT image FROM categories WHERE id=?').get(f.category_id)?.image || '');
    const result = db.prepare(`INSERT INTO products (sku,barcode,name_ar,name_fr,description,category_id,image,purchase_price,selling_price,stock,unit,low_stock_threshold,expiry_date,active)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(f.sku,f.barcode,f.name_ar,f.name_fr,f.description,f.category_id,image,f.purchase_price,f.selling_price,f.stock,f.unit,f.low_stock_threshold,f.expiry_date,f.active);
    if (f.stock > 0) db.prepare(`INSERT INTO stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,note)
      VALUES (?,'adjustment',?,?,0,'manual','رصيد افتتاحي عند إضافة المنتج')`).run(result.lastInsertRowid,f.stock,f.stock);
    res.redirect('/admin/products?created=1');
  } catch (e) { res.status(400).render('products', { title: 'المنتجات', products: db.prepare('SELECT p.*,c.name_ar category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id ORDER BY p.id DESC').all(), error: e.message }); }
}));
app.post('/admin/products/:id/edit', requireStaff, upload.single('image'), checkCsrf, asyncRoute(async (req, res) => {
  try {
    const old = db.prepare('SELECT * FROM products WHERE id=?').get(req.params.id);
    if (!old) return res.status(404).send('المنتج غير موجود');
    const f = productFields(req); validateProduct(f);
    if (f.stock < old.reserved) throw Object.assign(new Error('لا يمكن أن يكون المخزون أقل من الكمية المحجوزة'), { status: 400 });
    const image = req.file ? await saveImage(req.file) : old.image;
    db.prepare(`UPDATE products SET sku=?,barcode=?,name_ar=?,name_fr=?,description=?,category_id=?,image=?,purchase_price=?,selling_price=?,stock=?,unit=?,low_stock_threshold=?,expiry_date=?,active=?,updated_at=datetime('now') WHERE id=?`)
      .run(f.sku,f.barcode,f.name_ar,f.name_fr,f.description,f.category_id,image,f.purchase_price,f.selling_price,f.stock,f.unit,f.low_stock_threshold,f.expiry_date,f.active,req.params.id);
    if (f.stock !== old.stock) db.prepare(`INSERT INTO stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,note)
      VALUES (?,'adjustment',?,?,?,'manual','تعديل يدوي للمخزون')`).run(req.params.id,commerce.round(f.stock-old.stock),f.stock,old.reserved);
    res.redirect('/admin/products?updated=1');
  } catch (e) { res.status(400).render('products', { title: 'المنتجات', products: db.prepare('SELECT p.*,c.name_ar category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id ORDER BY p.id DESC').all(), error: e.message }); }
}));
app.post('/admin/products/:id/archive', requireAdmin, (req, res) => {
  db.prepare('UPDATE products SET active=0,updated_at=datetime(\'now\') WHERE id=?').run(req.params.id);
  res.redirect('/admin/products?archived=1');
});
app.post('/admin/products/:id/stock', requireStaff, (req, res) => {
  try {
    const delta = commerce.round(req.body.delta);
    const p = db.prepare('SELECT * FROM products WHERE id=?').get(req.params.id);
    if (!p || !Number.isFinite(delta) || delta === 0) throw new Error('قيمة التعديل غير صحيحة');
    const next = commerce.round(p.stock + delta);
    if (next < p.reserved || next < 0) throw new Error('التعديل سيخفض المخزون عن الكمية المحجوزة');
    transaction(() => {
      db.prepare('UPDATE products SET stock=?,updated_at=datetime(\'now\') WHERE id=?').run(next,p.id);
      db.prepare(`INSERT INTO stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,note) VALUES (?,'adjustment',?,?,?,'manual',?)`)
        .run(p.id,delta,next,p.reserved,String(req.body.note || 'تسوية مخزون'));
    });
    res.redirect('/admin/inventory?updated=1');
  } catch (e) { res.redirect('/admin/inventory?error='+encodeURIComponent(e.message)); }
});

// ---------- Orders and picking ----------
app.get('/admin/orders', requireStaff, (req, res) => {
  const status = String(req.query.status || '');
  const orders = db.prepare(`SELECT * FROM orders ${status ? 'WHERE status=?' : ''} ORDER BY id DESC LIMIT 200`).all(...(status ? [status] : []));
  res.render('orders', { title: 'الطلبات', orders, status });
});
app.get('/admin/orders/:id', requireStaff, asyncRoute(async (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!order) return res.status(404).render('error', { title: 'غير موجود', message: 'الطلب غير موجود.' });
  const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(order.id);
  const events = db.prepare('SELECT * FROM order_events WHERE order_id=? ORDER BY id').all(order.id);
  const qr = order.qr_token ? await qrDataUrl(order.qr_token) : null;
  res.render('order-detail', { title: `الطلب ${order.order_number}`, order, items, events, qr });
}));
app.post('/admin/orders/:id/action', requireStaff, (req, res) => {
  const id = Number(req.params.id); const actor = req.user.name; const action = req.body.action;
  try {
    if (action === 'confirm') commerce.confirmOrder(id, actor);
    else if (action === 'cancel') commerce.cancelOrder(id, actor, req.body.reason);
    else if (action === 'prepare') {
      const o = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
      if (!o || o.status !== 'CONFIRMED') throw new Error('لا يمكن بدء التحضير الآن');
      db.prepare("UPDATE orders SET status='PREPARING',updated_at=datetime('now') WHERE id=?").run(id);
      db.prepare("INSERT INTO order_events (order_id,status,note,actor_name) VALUES (?,'PREPARING','بدء التحضير',?)").run(id,actor);
    } else if (action === 'ready') commerce.markReady(id, actor);
    else if (action === 'dispatch') commerce.dispatchOrder(id, actor);
    else if (action === 'deliver') commerce.finalizeOrder(id, actor, false);
    else throw new Error('إجراء غير معروف');
    res.redirect('/admin/orders/'+id);
  } catch (e) { res.redirect('/admin/orders/'+id+'?error='+encodeURIComponent(e.message)); }
});
app.get('/admin/picking', requireStaff, (req, res) => {
  const orders = db.prepare("SELECT * FROM orders WHERE status IN ('CONFIRMED','PREPARING') ORDER BY confirmed_at,id").all();
  orders.forEach(o => {
    const stats = db.prepare('SELECT COUNT(*) AS total,COALESCE(SUM(reviewed),0) AS reviewed FROM order_items WHERE order_id=?').get(o.id);
    o.item_count = stats.total; o.reviewed_count = stats.reviewed;
  });
  res.render('picking', { title: 'فرز الطلبات', orders });
});
app.get('/admin/picking/:id', requireStaff, (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!order) return res.status(404).render('error', { title: 'غير موجود', message: 'الطلب غير موجود.' });
  const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(order.id);
  res.render('picking-detail', { title: `فرز ${order.order_number}`, order, items });
});
app.post('/admin/picking/:id', requireStaff, (req, res) => {
  try {
    const rows = (Array.isArray(req.body.rows) ? req.body.rows : []).map(r => ({ id:r.id, actual:r.actual, missing_reason:r.missing_reason }));
    commerce.updatePicking(Number(req.params.id), rows, req.user.name);
    res.redirect('/admin/picking/'+req.params.id+'?saved=1');
  } catch (e) { res.redirect('/admin/picking/'+req.params.id+'?error='+encodeURIComponent(e.message)); }
});

// ---------- QR scanner ----------
app.get('/admin/scanner', requireStaff, (req, res) => res.render('scanner', { title: 'ماسح QR' }));
app.post('/api/admin/scan', requireStaff, (req, res) => {
  try {
    const order = commerce.scanOrder(String(req.body.token || '').trim());
    const count = db.prepare('SELECT COALESCE(SUM(quantity_actual),0) AS count FROM order_items WHERE order_id=?').get(order.id).count;
    res.json({ id:order.id, order_number:order.order_number, status:order.status, fulfillment:order.fulfillment,
      total:order.total, item_count:count, customer_name:order.customer_name, already_delivered:false });
  } catch (e) { res.status(e.status || 400).json({ error:e.message }); }
});
app.post('/api/admin/scan/confirm', requireStaff, (req, res) => {
  try {
    const token = String(req.body.token || '').trim();
    const order = commerce.scanOrder(token);
    const result = commerce.finalizeOrder(order.id, req.user.name, true);
    res.json({ ok:true, ...result });
  } catch (e) { res.status(e.status || 400).json({ error:e.message }); }
});

// ---------- Inventory ----------
app.get('/admin/inventory', requireStaff, (req, res) => {
  const products = db.prepare(`SELECT p.*,c.name_ar category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.active=1 ORDER BY (p.stock-p.reserved) ASC`).all();
  const movements = db.prepare(`SELECT m.*,p.name_ar FROM stock_movements m LEFT JOIN products p ON p.id=m.product_id ORDER BY m.id DESC LIMIT 100`).all();
  res.render('inventory', { title: 'المخزون', products, movements, error:req.query.error });
});

// ---------- POS ----------
app.get('/admin/pos', requireStaff, (req, res) => {
  const products = db.prepare('SELECT * FROM products WHERE active=1 ORDER BY name_ar').all();
  const customers = db.prepare("SELECT id,name,phone FROM users WHERE role='customer' AND active=1 ORDER BY name").all();
  res.render('pos', { title: 'نقطة البيع', products, customers });
});
app.post('/api/admin/pos', requireStaff, (req, res) => {
  try { res.status(201).json(commerce.createPosSale({ items:req.body.items, paid:req.body.paid, discount:req.body.discount, customerId:req.body.customer_id || null, cashierName:req.user.name })); }
  catch (e) { res.status(e.status || 400).json({ error:e.message }); }
});
app.get('/admin/sales', requireStaff, (req, res) => {
  const sales = db.prepare('SELECT s.*,u.name AS customer_name FROM sales s LEFT JOIN users u ON u.id=s.customer_id ORDER BY s.id DESC LIMIT 200').all();
  res.render('sales', { title: 'المبيعات', sales });
});
app.get('/admin/sales/:id', requireStaff, (req, res) => {
  const sale = db.prepare('SELECT s.*,u.name AS customer_name,o.order_number FROM sales s LEFT JOIN users u ON u.id=s.customer_id LEFT JOIN orders o ON o.id=s.order_id WHERE s.id=?').get(req.params.id);
  if (!sale) return res.status(404).render('error', { title:'غير موجود', message:'البيع غير موجود.' });
  const items = db.prepare('SELECT * FROM sale_items WHERE sale_id=?').all(sale.id);
  const returns = db.prepare('SELECT * FROM sale_returns WHERE sale_id=?').all(sale.id);
  res.render('receipt', { title:`إيصال ${sale.receipt_number}`, sale, items, returns });
});
app.post('/admin/sales/:id/return', requireStaff, (req, res) => {
  try { commerce.returnSale(Number(req.params.id),Number(req.body.product_id),Number(req.body.quantity),req.body.reason,req.body.restock==='1',req.user.name); res.redirect('/admin/sales/'+req.params.id+'?returned=1'); }
  catch (e) { res.redirect('/admin/sales/'+req.params.id+'?error='+encodeURIComponent(e.message)); }
});

// ---------- Suppliers and purchasing ----------
app.get('/admin/suppliers', requireStaff, (req, res) => {
  const suppliers = db.prepare('SELECT * FROM suppliers ORDER BY name').all();
  const payments = db.prepare('SELECT sp.*,s.name supplier_name FROM supplier_payments sp JOIN suppliers s ON s.id=sp.supplier_id ORDER BY sp.id DESC LIMIT 50').all();
  res.render('suppliers', { title:'الموردون', suppliers, payments });
});
app.post('/admin/suppliers', requireStaff, (req, res) => {
  db.prepare('INSERT INTO suppliers (name,phone,address,notes) VALUES (?,?,?,?)').run(String(req.body.name||'').trim(),String(req.body.phone||''),String(req.body.address||''),String(req.body.notes||''));
  res.redirect('/admin/suppliers');
});
app.post('/admin/suppliers/:id/payment', requireStaff, (req, res) => {
  const amount = commerce.round(req.body.amount);
  if (!Number.isFinite(amount) || amount<=0) return res.redirect('/admin/suppliers?error=invalid');
  transaction(() => {
    const supplier = db.prepare('SELECT * FROM suppliers WHERE id=?').get(req.params.id);
    if (!supplier) throw new Error('المورد غير موجود');
    db.prepare('INSERT INTO supplier_payments (supplier_id,amount,method,note) VALUES (?,?,?,?)').run(supplier.id,amount,'cash',String(req.body.note||''));
    db.prepare('UPDATE suppliers SET balance=balance-? WHERE id=?').run(amount,supplier.id);
  });
  res.redirect('/admin/suppliers?paid=1');
});
app.get('/admin/purchases', requireStaff, (req, res) => {
  const suppliers = db.prepare('SELECT * FROM suppliers WHERE active=1 ORDER BY name').all();
  const products = db.prepare('SELECT * FROM products WHERE active=1 ORDER BY name_ar').all();
  const purchases = db.prepare('SELECT p.*,s.name supplier_name FROM purchases p JOIN suppliers s ON s.id=p.supplier_id ORDER BY p.id DESC').all();
  res.render('purchases', { title:'المشتريات', suppliers, products, purchases });
});
app.post('/admin/purchases', requireStaff, (req, res) => {
  try {
    const rows = Array.isArray(req.body.items) ? req.body.items : [];
    commerce.receivePurchase({ supplierId:Number(req.body.supplier_id),reference:String(req.body.reference||''),paid:Number(req.body.paid||0),notes:req.body.notes,items:rows });
    res.redirect('/admin/purchases?received=1');
  } catch (e) { res.redirect('/admin/purchases?error='+encodeURIComponent(e.message)); }
});

// ---------- Customers, expenses, reports ----------
app.get('/admin/customers', requireStaff, (req, res) => {
  const customers = db.prepare(`SELECT u.*,COUNT(o.id) AS orders_count,COALESCE(SUM(CASE WHEN o.status='DELIVERED' THEN o.total ELSE 0 END),0) AS spent
    FROM users u LEFT JOIN orders o ON o.user_id=u.id WHERE u.role='customer' GROUP BY u.id ORDER BY u.id DESC`).all();
  const payments = db.prepare('SELECT cp.*,u.name customer_name FROM customer_payments cp JOIN users u ON u.id=cp.customer_id ORDER BY cp.id DESC LIMIT 50').all();
  res.render('customers', { title:'العملاء', customers, payments });
});
app.post('/admin/customers/:id/payment', requireStaff, (req, res) => {
  const amount = commerce.round(req.body.amount);
  if (!Number.isFinite(amount) || amount<=0) return res.redirect('/admin/customers?error=invalid');
  transaction(() => {
    const customer = db.prepare("SELECT * FROM users WHERE id=? AND role='customer'").get(req.params.id);
    if (!customer) throw new Error('العميل غير موجود');
    db.prepare('INSERT INTO customer_payments (customer_id,amount,method,note) VALUES (?,?,?,?)').run(customer.id,amount,'cash',String(req.body.note||''));
    db.prepare('UPDATE users SET balance=balance-? WHERE id=?').run(amount,customer.id);
  });
  res.redirect('/admin/customers?paid=1');
});
app.post('/admin/customers/:id/charge', requireStaff, (req, res) => {
  const amount = commerce.round(req.body.amount);
  if (!Number.isFinite(amount) || amount<=0) return res.redirect('/admin/customers?error=invalid');
  db.prepare('UPDATE users SET balance=balance+? WHERE id=?').run(amount,req.params.id);
  res.redirect('/admin/customers?charged=1');
});
app.get('/admin/expenses', requireStaff, (req, res) => {
  const expenses = db.prepare('SELECT * FROM expenses ORDER BY expense_date DESC,id DESC LIMIT 200').all();
  res.render('expenses', { title:'المصاريف', expenses });
});
app.post('/admin/expenses', requireStaff, (req, res) => {
  const amount = Number(req.body.amount);
  if (!String(req.body.title||'').trim() || !Number.isFinite(amount) || amount<=0) return res.redirect('/admin/expenses?error=invalid');
  db.prepare('INSERT INTO expenses (title,amount,category,expense_date,notes) VALUES (?,?,?,?,?)').run(String(req.body.title).trim(),amount,String(req.body.category||'other'),String(req.body.expense_date||new Date().toISOString().slice(0,10)),String(req.body.notes||''));
  res.redirect('/admin/expenses?added=1');
});
app.post('/admin/expenses/:id/delete', requireAdmin, (req, res) => { db.prepare('DELETE FROM expenses WHERE id=?').run(req.params.id); res.redirect('/admin/expenses'); });
app.get('/admin/reports', requireStaff, (req, res) => {
  const period = ['day','week','month'].includes(req.query.period) ? req.query.period : 'day';
  const anchor = /^\d{4}-\d{2}-\d{2}$/.test(req.query.anchor||'') ? req.query.anchor : undefined;
  res.render('reports', { title:'التقارير والأرباح', data:reports.report(period,anchor) });
});
app.get('/admin/reports/export', requireStaff, (req, res) => {
  const period = ['day','week','month'].includes(req.query.period) ? req.query.period : 'day';
  const data = reports.report(period,req.query.anchor);
  const lines = [['المنتج','الكمية','المبيعات','الربح الإجمالي'],...data.topProducts.map(p=>[p.name_snapshot,p.qty,p.revenue.toFixed(2),p.profit.toFixed(2)])];
  const csv = '\uFEFF'+lines.map(row=>row.map(v=>`"${String(v).replace(/"/g,'""')}"`).join(',')).join('\n');
  res.setHeader('Content-Type','text/csv; charset=utf-8'); res.setHeader('Content-Disposition',`attachment; filename="aza-report-${data.anchor}.csv"`); res.send(csv);
});

// ---------- Backups ----------
app.get('/admin/backups', requireAdmin, (req,res) => {
  const files = fs.readdirSync(BACKUP_DIR).filter(f=>f.endsWith('.db')).sort().reverse()
    .map(name => ({ name, size: fs.statSync(path.join(BACKUP_DIR,name)).size }));
  res.render('backups', { title:'النسخ الاحتياطية', files, dbPath:process.env.DB_PATH || 'SQLite WAL' });
});
app.post('/admin/backups', requireAdmin, asyncRoute(async (req,res) => { await backup(); res.redirect('/admin/backups?created=1'); }));
app.get('/admin/backups/:file', requireAdmin, (req,res) => {
  const file = path.basename(req.params.file);
  if (!file.endsWith('.db')) return res.status(400).send('ملف غير صالح');
  res.download(path.join(BACKUP_DIR,file));
});

// ---------- PWA ----------
app.get('/manifest.webmanifest', (_req,res) => {
  res.json({ name:'AZA MARKET', short_name:'AZA MARKET', description:'تسوق موادك الغذائية بثقة', start_url:'/', display:'standalone',
    background_color:'#080D0B', theme_color:'#00C853', dir:'rtl', lang:'ar',
    icons:[{src:'/icons/icon-192.png',sizes:'192x192',type:'image/png'},{src:'/icons/icon-512.png',sizes:'512x512',type:'image/png',purpose:'any maskable'}] });
});

app.use((req,res) => res.status(404).render('error',{title:'الصفحة غير موجودة',message:'الرابط الذي تبحث عنه غير متوفر.'}));
app.use((err,req,res,_next) => {
  if (!err.status || err.status >= 500) console.error(err);
  if (res.headersSent) return;
  const message = err.code==='LIMIT_FILE_SIZE' ? 'حجم الصورة كبير جداً (الحد 5MB)' : err.message || 'حدث خطأ غير متوقع';
  if (req.path.startsWith('/api/')) return res.status(err.status || 500).json({ error: message });
  res.status(err.status || 500).render('error',{title:'حدث خطأ',message});
});

dailyBackupIfNeeded();
if (isProduction && developmentSecret) {
  throw new Error('QR_SECRET must be configured with a unique random value before starting AZA MARKET in production.');
}
if (developmentSecret) console.warn('WARNING: QR_SECRET is not set. Configure it before production deployment.');
app.listen(PORT,HOST,()=>console.log(`AZA MARKET running at http://${HOST}:${PORT}`));

module.exports = app;
).test(req.path);
  if (multipart && productUpload) return multipartCsrfOriginGuard(req, res, next);
  return checkCsrf(req, res, next);
}
app.use(csrf);

function requireAuth(req, res, next) {
  if (!req.user) return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  next();
}
function requireStaff(req, res, next) {
  if (!req.user) return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  if (!['admin', 'staff'].includes(req.user.role)) return res.status(403).render('error', { title: 'غير مسموح', message: 'هذه الصفحة مخصصة لفريق المتجر فقط.' });
  next();
}
function requireAdmin(req, res, next) {
  if (!req.user) return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  if (req.user.role !== 'admin') return res.status(403).render('error', { title: 'غير مسموح', message: 'هذه العملية تتطلب صلاحية المدير.' });
  next();
}

const authAttempts = new Map();
function authRateLimit(req, res, next) {
  const key = req.ip;
  const now = Date.now();
  const record = authAttempts.get(key) || { count: 0, reset: now + 15 * 60000 };
  if (record.reset < now) { record.count = 0; record.reset = now + 15 * 60000; }
  record.count++;
  authAttempts.set(key, record);
  if (record.count > 15) return res.status(429).render('error', { title: 'محاولات كثيرة', message: 'يرجى الانتظار 15 دقيقة قبل المحاولة مجدداً.' });
  next();
}

function loginUser(req, res, user) {
  const old = sha256(req.session.rawToken || req.session.token);
  db.prepare('DELETE FROM sessions WHERE token_hash=?').run(old);
  const session = createSession(user.id);
  res.cookie('aza_session', session.token, {
    httpOnly: true, sameSite: 'lax', secure: isProduction || req.secure,
    maxAge: SESSION_DAYS * 86400000, path: '/'
  });
  req.session = session;
  req.user = user;
}

// ---------- Public storefront ----------
app.get('/', asyncRoute(async (req, res) => {
  const featured = db.prepare(`SELECT p.*,c.name_ar AS category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id
    WHERE p.active=1 ORDER BY p.id LIMIT 8`).all();
  res.render('home', { title: 'AZA MARKET | تسوق يومك بثقة', featured });
}));

app.get('/products', (req, res) => {
  const q = String(req.query.q || '').trim();
  const category = String(req.query.category || '');
  const sort = String(req.query.sort || 'featured');
  const clauses = ['p.active=1'];
  const params = [];
  if (q) { clauses.push('(p.name_ar LIKE ? OR p.name_fr LIKE ? OR p.barcode LIKE ? OR p.sku LIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`); }
  if (category) { clauses.push('c.slug=?'); params.push(category); }
  const order = sort === 'price_asc' ? 'p.selling_price ASC' : sort === 'price_desc' ? 'p.selling_price DESC' : sort === 'name' ? 'p.name_ar ASC' : 'p.id ASC';
  const products = db.prepare(`SELECT p.*,c.name_ar AS category_name,c.slug AS category_slug FROM products p
    LEFT JOIN categories c ON c.id=p.category_id WHERE ${clauses.join(' AND ')} ORDER BY ${order} LIMIT 100`).all(...params);
  res.render('products', { title: q ? `بحث: ${q}` : 'جميع المنتجات', products, q, category, sort });
});

app.get('/products/:id', (req, res, next) => {
  const product = db.prepare(`SELECT p.*,c.name_ar AS category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id
    WHERE p.id=? AND p.active=1`).get(req.params.id);
  if (!product) return next();
  const related = db.prepare(`SELECT * FROM products WHERE category_id=? AND id!=? AND active=1 LIMIT 4`).all(product.category_id, product.id);
  res.render('product', { title: product.name_ar, product, related });
});

app.get('/cart', (req, res) => res.render('cart', { title: 'سلة التسوق' }));
app.get('/track', (req, res) => res.render('track', { title: 'تتبع الطلب', order: null, error: null }));
app.post('/track', authRateLimit, (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE order_number=? AND phone=?').get(String(req.body.order_number || '').trim(), String(req.body.phone || '').trim());
  if (!order) return res.render('track', { title: 'تتبع الطلب', order: null, error: 'لم نعثر على طلب بهذه المعلومات.' });
  const events = db.prepare('SELECT * FROM order_events WHERE order_id=? ORDER BY id').all(order.id);
  const items = db.prepare('SELECT name_snapshot,quantity_ordered,quantity_actual,unit_snapshot FROM order_items WHERE order_id=?').all(order.id);
  res.render('track', { title: 'تتبع الطلب', order, items, events, error: null });
});

app.get('/login', (req, res) => res.render('login', { title: 'تسجيل الدخول', error: null, next: req.query.next || '/account' }));
app.post('/login', authRateLimit, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE email=? AND active=1').get(String(req.body.email || '').trim().toLowerCase());
  if (!user || !verifyPassword(req.body.password || '', user.password_hash)) {
    return res.status(401).render('login', { title: 'تسجيل الدخول', error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة.', next: req.body.next || '/account' });
  }
  loginUser(req, res, user);
  let target = String(req.body.next || '/account');
  if (target === '/account' && ['admin','staff'].includes(user.role)) target = '/admin';
  res.redirect(target.startsWith('/') && !target.startsWith('//') ? target : '/account');
});

app.get('/register', (req, res) => res.render('register', { title: 'إنشاء حساب', error: null }));
app.post('/register', authRateLimit, (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const phone = String(req.body.phone || '').replace(/[\s-]/g, '');
  const password = String(req.body.password || '');
  const address = String(req.body.address || '').trim();
  let error = null;
  if (name.length < 2) error = 'الاسم الكامل مطلوب.';
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) error = 'البريد الإلكتروني غير صحيح.';
  else if (!/^(\+212|0)[5-7]\d{8}$/.test(phone)) error = 'رقم الهاتف المغربي غير صحيح.';
  else if (password.length < 8) error = 'كلمة المرور يجب أن تحتوي على 8 أحرف على الأقل.';
  if (error) return res.status(400).render('register', { title: 'إنشاء حساب', error });
  try {
    const result = db.prepare(`INSERT INTO users (name,email,phone,password_hash,role,address) VALUES (?,?,?,?,'customer',?)`)
      .run(name, email, phone, hashPassword(password), address);
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(result.lastInsertRowid);
    loginUser(req, res, user);
    res.redirect('/account');
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return res.status(409).render('register', { title: 'إنشاء حساب', error: 'هذا البريد الإلكتروني مسجل بالفعل.' });
    throw e;
  }
});

app.post('/logout', (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha256(req.session.rawToken || req.session.token));
  res.clearCookie('aza_session');
  res.redirect('/');
});

app.get('/account', requireAuth, (req, res) => {
  const orders = db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY id DESC').all(req.user.id);
  const payments = db.prepare('SELECT * FROM customer_payments WHERE customer_id=? ORDER BY id DESC LIMIT 20').all(req.user.id);
  const notifications = db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 20').all(req.user.id);
  res.render('account', { title: 'حسابي', orders, payments, notifications });
});
app.post('/account/notifications/read', requireAuth, (req, res) => {
  db.prepare('UPDATE notifications SET read=1 WHERE user_id=?').run(req.user.id);
  res.redirect('/account#notifications');
});
app.post('/account/profile', requireAuth, (req, res) => {
  const name = String(req.body.name || '').trim();
  const phone = String(req.body.phone || '').replace(/[\s-]/g, '');
  const address = String(req.body.address || '').trim();
  if (name.length < 2 || !/^(\+212|0)[5-7]\d{8}$/.test(phone)) return res.redirect('/account?error=invalid');
  db.prepare('UPDATE users SET name=?,phone=?,address=? WHERE id=?').run(name, phone, address, req.user.id);
  res.redirect('/account?updated=1');
});
app.post('/account/password', requireAuth, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  const next = String(req.body.new_password || '');
  if (!verifyPassword(req.body.current_password || '', user.password_hash)) return res.redirect('/account?error=current_password');
  if (next.length < 8) return res.redirect('/account?error=weak_password');
  db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPassword(next), user.id);
  db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(user.id, sha256(req.session.rawToken || req.session.token));
  res.redirect('/account?password_updated=1');
});
app.get('/account/orders/:id', requireAuth, asyncRoute(async (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!order) return res.status(404).render('error', { title: 'الطلب غير موجود', message: 'لا يمكنك الوصول إلى هذا الطلب.' });
  const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(order.id);
  const events = db.prepare('SELECT * FROM order_events WHERE order_id=? ORDER BY id').all(order.id);
  const qr = order.qr_token ? await qrDataUrl(order.qr_token) : null;
  res.render('order', { title: `الطلب ${order.order_number}`, order, items, events, qr });
}));
app.post('/account/orders/:id/cancel', requireAuth, (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!order) return res.status(404).send('الطلب غير موجود');
  try { commerce.cancelOrder(order.id, req.user.name, 'إلغاء من العميل'); res.redirect(`/account/orders/${order.id}?cancelled=1`); }
  catch (e) { res.redirect(`/account/orders/${order.id}?error=${encodeURIComponent(e.message)}`); }
});

app.post('/account/orders/:id/final-price', requireAuth, (req, res) => {
  const orderId = Number(req.params.id);
  const approved = req.body.decision === 'approve';
  if (!['approve', 'reject'].includes(req.body.decision)) return res.redirect(`/account/orders/${orderId}?error=${encodeURIComponent('اختيار غير صالح')}`);
  try {
    commerce.respondToFinalPrice(orderId, req.user.id, approved);
    res.redirect(`/account/orders/${orderId}?${approved ? 'approved=1' : 'cancelled=1'}`);
  } catch (e) {
    res.redirect(`/account/orders/${orderId}?error=${encodeURIComponent(e.message)}`);
  }
});

app.post('/api/orders', requireAuth, (req, res) => {
  const result = commerce.createOrder({
    user: req.user, customerName: req.body.customer_name, phone: req.body.phone,
    address: req.body.address, fulfillment: req.body.fulfillment, notes: req.body.notes, items: req.body.items
  });
  res.status(201).json(result);
});

app.get('/api/products', (req, res) => {
  const q = String(req.query.q || '').trim();
  const limit = req.query.all === '1' ? 500 : 30;
  const rows = db.prepare(`SELECT id,name_ar,name_fr,barcode,sku,selling_price,stock,reserved,unit,image FROM products
    WHERE active=1 AND (name_ar LIKE ? OR name_fr LIKE ? OR barcode=? OR sku=?) ORDER BY name_ar LIMIT ?`).all(`%${q}%`, `%${q}%`, q, q, limit);
  res.json(rows.map(p => ({ ...p, available: commerce.round(p.stock - p.reserved) })));
});

// ---------- Admin dashboard ----------
app.get('/admin', requireStaff, (req, res) => res.render('dashboard', { title: 'لوحة التحكم', data: reports.dashboard() }));
app.get('/admin/products', requireStaff, (req, res) => {
  const products = db.prepare(`SELECT p.*,c.name_ar AS category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id ORDER BY p.id DESC`).all();
  res.render('products', { title: 'المنتجات', products, error: req.query.error });
});
app.get('/admin/products/new', requireStaff, (req, res) => res.render('product-form', { title: 'إضافة منتج', product: null }));
app.get('/admin/products/:id/edit', requireStaff, (req, res) => {
  const product = db.prepare('SELECT * FROM products WHERE id=?').get(req.params.id);
  if (!product) return res.status(404).render('error', { title: 'غير موجود', message: 'المنتج غير موجود.' });
  res.render('product-form', { title: 'تعديل منتج', product });
});

function productFields(req) {
  const barcode = String(req.body.barcode || '').trim() || null;
  return {
    sku: String(req.body.sku || '').trim(), barcode,
    name_ar: String(req.body.name_ar || '').trim(), name_fr: String(req.body.name_fr || '').trim(),
    description: String(req.body.description || '').trim(), category_id: Number(req.body.category_id) || null,
    purchase_price: Number(req.body.purchase_price), selling_price: Number(req.body.selling_price),
    stock: Number(req.body.stock), unit: String(req.body.unit || 'piece'),
    low_stock_threshold: Number(req.body.low_stock_threshold), expiry_date: String(req.body.expiry_date || '') || null,
    active: req.body.active === '0' ? 0 : 1
  };
}
function validateProduct(f) {
  if (!f.sku || !f.name_ar || !['piece','kg','gram','liter','box'].includes(f.unit)) throw Object.assign(new Error('بيانات المنتج ناقصة'), { status: 400 });
  if (![f.purchase_price,f.selling_price,f.stock,f.low_stock_threshold].every(Number.isFinite) || f.purchase_price < 0 || f.selling_price < 0 || f.stock < 0 || f.low_stock_threshold < 0) throw Object.assign(new Error('قيم الأسعار والمخزون غير صحيحة'), { status: 400 });
}

app.post('/admin/products', requireStaff, upload.single('image'), checkCsrf, asyncRoute(async (req, res) => {
  try {
    const f = productFields(req); validateProduct(f);
    const image = req.file ? await saveImage(req.file) : (db.prepare('SELECT image FROM categories WHERE id=?').get(f.category_id)?.image || '');
    const result = db.prepare(`INSERT INTO products (sku,barcode,name_ar,name_fr,description,category_id,image,purchase_price,selling_price,stock,unit,low_stock_threshold,expiry_date,active)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(f.sku,f.barcode,f.name_ar,f.name_fr,f.description,f.category_id,image,f.purchase_price,f.selling_price,f.stock,f.unit,f.low_stock_threshold,f.expiry_date,f.active);
    if (f.stock > 0) db.prepare(`INSERT INTO stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,note)
      VALUES (?,'adjustment',?,?,0,'manual','رصيد افتتاحي عند إضافة المنتج')`).run(result.lastInsertRowid,f.stock,f.stock);
    res.redirect('/admin/products?created=1');
  } catch (e) { res.status(400).render('products', { title: 'المنتجات', products: db.prepare('SELECT p.*,c.name_ar category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id ORDER BY p.id DESC').all(), error: e.message }); }
}));
app.post('/admin/products/:id/edit', requireStaff, upload.single('image'), checkCsrf, asyncRoute(async (req, res) => {
  try {
    const old = db.prepare('SELECT * FROM products WHERE id=?').get(req.params.id);
    if (!old) return res.status(404).send('المنتج غير موجود');
    const f = productFields(req); validateProduct(f);
    if (f.stock < old.reserved) throw Object.assign(new Error('لا يمكن أن يكون المخزون أقل من الكمية المحجوزة'), { status: 400 });
    const image = req.file ? await saveImage(req.file) : old.image;
    db.prepare(`UPDATE products SET sku=?,barcode=?,name_ar=?,name_fr=?,description=?,category_id=?,image=?,purchase_price=?,selling_price=?,stock=?,unit=?,low_stock_threshold=?,expiry_date=?,active=?,updated_at=datetime('now') WHERE id=?`)
      .run(f.sku,f.barcode,f.name_ar,f.name_fr,f.description,f.category_id,image,f.purchase_price,f.selling_price,f.stock,f.unit,f.low_stock_threshold,f.expiry_date,f.active,req.params.id);
    if (f.stock !== old.stock) db.prepare(`INSERT INTO stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,note)
      VALUES (?,'adjustment',?,?,?,'manual','تعديل يدوي للمخزون')`).run(req.params.id,commerce.round(f.stock-old.stock),f.stock,old.reserved);
    res.redirect('/admin/products?updated=1');
  } catch (e) { res.status(400).render('products', { title: 'المنتجات', products: db.prepare('SELECT p.*,c.name_ar category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id ORDER BY p.id DESC').all(), error: e.message }); }
}));
app.post('/admin/products/:id/archive', requireAdmin, (req, res) => {
  db.prepare('UPDATE products SET active=0,updated_at=datetime(\'now\') WHERE id=?').run(req.params.id);
  res.redirect('/admin/products?archived=1');
});
app.post('/admin/products/:id/stock', requireStaff, (req, res) => {
  try {
    const delta = commerce.round(req.body.delta);
    const p = db.prepare('SELECT * FROM products WHERE id=?').get(req.params.id);
    if (!p || !Number.isFinite(delta) || delta === 0) throw new Error('قيمة التعديل غير صحيحة');
    const next = commerce.round(p.stock + delta);
    if (next < p.reserved || next < 0) throw new Error('التعديل سيخفض المخزون عن الكمية المحجوزة');
    transaction(() => {
      db.prepare('UPDATE products SET stock=?,updated_at=datetime(\'now\') WHERE id=?').run(next,p.id);
      db.prepare(`INSERT INTO stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,note) VALUES (?,'adjustment',?,?,?,'manual',?)`)
        .run(p.id,delta,next,p.reserved,String(req.body.note || 'تسوية مخزون'));
    });
    res.redirect('/admin/inventory?updated=1');
  } catch (e) { res.redirect('/admin/inventory?error='+encodeURIComponent(e.message)); }
});

// ---------- Orders and picking ----------
app.get('/admin/orders', requireStaff, (req, res) => {
  const status = String(req.query.status || '');
  const orders = db.prepare(`SELECT * FROM orders ${status ? 'WHERE status=?' : ''} ORDER BY id DESC LIMIT 200`).all(...(status ? [status] : []));
  res.render('orders', { title: 'الطلبات', orders, status });
});
app.get('/admin/orders/:id', requireStaff, asyncRoute(async (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!order) return res.status(404).render('error', { title: 'غير موجود', message: 'الطلب غير موجود.' });
  const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(order.id);
  const events = db.prepare('SELECT * FROM order_events WHERE order_id=? ORDER BY id').all(order.id);
  const qr = order.qr_token ? await qrDataUrl(order.qr_token) : null;
  res.render('order-detail', { title: `الطلب ${order.order_number}`, order, items, events, qr });
}));
app.post('/admin/orders/:id/action', requireStaff, (req, res) => {
  const id = Number(req.params.id); const actor = req.user.name; const action = req.body.action;
  try {
    if (action === 'confirm') commerce.confirmOrder(id, actor);
    else if (action === 'cancel') commerce.cancelOrder(id, actor, req.body.reason);
    else if (action === 'prepare') {
      const o = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
      if (!o || o.status !== 'CONFIRMED') throw new Error('لا يمكن بدء التحضير الآن');
      db.prepare("UPDATE orders SET status='PREPARING',updated_at=datetime('now') WHERE id=?").run(id);
      db.prepare("INSERT INTO order_events (order_id,status,note,actor_name) VALUES (?,'PREPARING','بدء التحضير',?)").run(id,actor);
    } else if (action === 'ready') commerce.markReady(id, actor);
    else if (action === 'dispatch') commerce.dispatchOrder(id, actor);
    else if (action === 'deliver') commerce.finalizeOrder(id, actor, false);
    else throw new Error('إجراء غير معروف');
    res.redirect('/admin/orders/'+id);
  } catch (e) { res.redirect('/admin/orders/'+id+'?error='+encodeURIComponent(e.message)); }
});
app.get('/admin/picking', requireStaff, (req, res) => {
  const orders = db.prepare("SELECT * FROM orders WHERE status IN ('CONFIRMED','PREPARING') ORDER BY confirmed_at,id").all();
  orders.forEach(o => {
    const stats = db.prepare('SELECT COUNT(*) AS total,COALESCE(SUM(reviewed),0) AS reviewed FROM order_items WHERE order_id=?').get(o.id);
    o.item_count = stats.total; o.reviewed_count = stats.reviewed;
  });
  res.render('picking', { title: 'فرز الطلبات', orders });
});
app.get('/admin/picking/:id', requireStaff, (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!order) return res.status(404).render('error', { title: 'غير موجود', message: 'الطلب غير موجود.' });
  const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(order.id);
  res.render('picking-detail', { title: `فرز ${order.order_number}`, order, items });
});
app.post('/admin/picking/:id', requireStaff, (req, res) => {
  try {
    const rows = (Array.isArray(req.body.rows) ? req.body.rows : []).map(r => ({ id:r.id, actual:r.actual, missing_reason:r.missing_reason }));
    commerce.updatePicking(Number(req.params.id), rows, req.user.name);
    res.redirect('/admin/picking/'+req.params.id+'?saved=1');
  } catch (e) { res.redirect('/admin/picking/'+req.params.id+'?error='+encodeURIComponent(e.message)); }
});

// ---------- QR scanner ----------
app.get('/admin/scanner', requireStaff, (req, res) => res.render('scanner', { title: 'ماسح QR' }));
app.post('/api/admin/scan', requireStaff, (req, res) => {
  try {
    const order = commerce.scanOrder(String(req.body.token || '').trim());
    const count = db.prepare('SELECT COALESCE(SUM(quantity_actual),0) AS count FROM order_items WHERE order_id=?').get(order.id).count;
    res.json({ id:order.id, order_number:order.order_number, status:order.status, fulfillment:order.fulfillment,
      total:order.total, item_count:count, customer_name:order.customer_name, already_delivered:false });
  } catch (e) { res.status(e.status || 400).json({ error:e.message }); }
});
app.post('/api/admin/scan/confirm', requireStaff, (req, res) => {
  try {
    const token = String(req.body.token || '').trim();
    const order = commerce.scanOrder(token);
    const result = commerce.finalizeOrder(order.id, req.user.name, true);
    res.json({ ok:true, ...result });
  } catch (e) { res.status(e.status || 400).json({ error:e.message }); }
});

// ---------- Inventory ----------
app.get('/admin/inventory', requireStaff, (req, res) => {
  const products = db.prepare(`SELECT p.*,c.name_ar category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.active=1 ORDER BY (p.stock-p.reserved) ASC`).all();
  const movements = db.prepare(`SELECT m.*,p.name_ar FROM stock_movements m LEFT JOIN products p ON p.id=m.product_id ORDER BY m.id DESC LIMIT 100`).all();
  res.render('inventory', { title: 'المخزون', products, movements, error:req.query.error });
});

// ---------- POS ----------
app.get('/admin/pos', requireStaff, (req, res) => {
  const products = db.prepare('SELECT * FROM products WHERE active=1 ORDER BY name_ar').all();
  const customers = db.prepare("SELECT id,name,phone FROM users WHERE role='customer' AND active=1 ORDER BY name").all();
  res.render('pos', { title: 'نقطة البيع', products, customers });
});
app.post('/api/admin/pos', requireStaff, (req, res) => {
  try { res.status(201).json(commerce.createPosSale({ items:req.body.items, paid:req.body.paid, discount:req.body.discount, customerId:req.body.customer_id || null, cashierName:req.user.name })); }
  catch (e) { res.status(e.status || 400).json({ error:e.message }); }
});
app.get('/admin/sales', requireStaff, (req, res) => {
  const sales = db.prepare('SELECT s.*,u.name AS customer_name FROM sales s LEFT JOIN users u ON u.id=s.customer_id ORDER BY s.id DESC LIMIT 200').all();
  res.render('sales', { title: 'المبيعات', sales });
});
app.get('/admin/sales/:id', requireStaff, (req, res) => {
  const sale = db.prepare('SELECT s.*,u.name AS customer_name,o.order_number FROM sales s LEFT JOIN users u ON u.id=s.customer_id LEFT JOIN orders o ON o.id=s.order_id WHERE s.id=?').get(req.params.id);
  if (!sale) return res.status(404).render('error', { title:'غير موجود', message:'البيع غير موجود.' });
  const items = db.prepare('SELECT * FROM sale_items WHERE sale_id=?').all(sale.id);
  const returns = db.prepare('SELECT * FROM sale_returns WHERE sale_id=?').all(sale.id);
  res.render('receipt', { title:`إيصال ${sale.receipt_number}`, sale, items, returns });
});
app.post('/admin/sales/:id/return', requireStaff, (req, res) => {
  try { commerce.returnSale(Number(req.params.id),Number(req.body.product_id),Number(req.body.quantity),req.body.reason,req.body.restock==='1',req.user.name); res.redirect('/admin/sales/'+req.params.id+'?returned=1'); }
  catch (e) { res.redirect('/admin/sales/'+req.params.id+'?error='+encodeURIComponent(e.message)); }
});

// ---------- Suppliers and purchasing ----------
app.get('/admin/suppliers', requireStaff, (req, res) => {
  const suppliers = db.prepare('SELECT * FROM suppliers ORDER BY name').all();
  const payments = db.prepare('SELECT sp.*,s.name supplier_name FROM supplier_payments sp JOIN suppliers s ON s.id=sp.supplier_id ORDER BY sp.id DESC LIMIT 50').all();
  res.render('suppliers', { title:'الموردون', suppliers, payments });
});
app.post('/admin/suppliers', requireStaff, (req, res) => {
  db.prepare('INSERT INTO suppliers (name,phone,address,notes) VALUES (?,?,?,?)').run(String(req.body.name||'').trim(),String(req.body.phone||''),String(req.body.address||''),String(req.body.notes||''));
  res.redirect('/admin/suppliers');
});
app.post('/admin/suppliers/:id/payment', requireStaff, (req, res) => {
  const amount = commerce.round(req.body.amount);
  if (!Number.isFinite(amount) || amount<=0) return res.redirect('/admin/suppliers?error=invalid');
  transaction(() => {
    const supplier = db.prepare('SELECT * FROM suppliers WHERE id=?').get(req.params.id);
    if (!supplier) throw new Error('المورد غير موجود');
    db.prepare('INSERT INTO supplier_payments (supplier_id,amount,method,note) VALUES (?,?,?,?)').run(supplier.id,amount,'cash',String(req.body.note||''));
    db.prepare('UPDATE suppliers SET balance=balance-? WHERE id=?').run(amount,supplier.id);
  });
  res.redirect('/admin/suppliers?paid=1');
});
app.get('/admin/purchases', requireStaff, (req, res) => {
  const suppliers = db.prepare('SELECT * FROM suppliers WHERE active=1 ORDER BY name').all();
  const products = db.prepare('SELECT * FROM products WHERE active=1 ORDER BY name_ar').all();
  const purchases = db.prepare('SELECT p.*,s.name supplier_name FROM purchases p JOIN suppliers s ON s.id=p.supplier_id ORDER BY p.id DESC').all();
  res.render('purchases', { title:'المشتريات', suppliers, products, purchases });
});
app.post('/admin/purchases', requireStaff, (req, res) => {
  try {
    const rows = Array.isArray(req.body.items) ? req.body.items : [];
    commerce.receivePurchase({ supplierId:Number(req.body.supplier_id),reference:String(req.body.reference||''),paid:Number(req.body.paid||0),notes:req.body.notes,items:rows });
    res.redirect('/admin/purchases?received=1');
  } catch (e) { res.redirect('/admin/purchases?error='+encodeURIComponent(e.message)); }
});

// ---------- Customers, expenses, reports ----------
app.get('/admin/customers', requireStaff, (req, res) => {
  const customers = db.prepare(`SELECT u.*,COUNT(o.id) AS orders_count,COALESCE(SUM(CASE WHEN o.status='DELIVERED' THEN o.total ELSE 0 END),0) AS spent
    FROM users u LEFT JOIN orders o ON o.user_id=u.id WHERE u.role='customer' GROUP BY u.id ORDER BY u.id DESC`).all();
  const payments = db.prepare('SELECT cp.*,u.name customer_name FROM customer_payments cp JOIN users u ON u.id=cp.customer_id ORDER BY cp.id DESC LIMIT 50').all();
  res.render('customers', { title:'العملاء', customers, payments });
});
app.post('/admin/customers/:id/payment', requireStaff, (req, res) => {
  const amount = commerce.round(req.body.amount);
  if (!Number.isFinite(amount) || amount<=0) return res.redirect('/admin/customers?error=invalid');
  transaction(() => {
    const customer = db.prepare("SELECT * FROM users WHERE id=? AND role='customer'").get(req.params.id);
    if (!customer) throw new Error('العميل غير موجود');
    db.prepare('INSERT INTO customer_payments (customer_id,amount,method,note) VALUES (?,?,?,?)').run(customer.id,amount,'cash',String(req.body.note||''));
    db.prepare('UPDATE users SET balance=balance-? WHERE id=?').run(amount,customer.id);
  });
  res.redirect('/admin/customers?paid=1');
});
app.post('/admin/customers/:id/charge', requireStaff, (req, res) => {
  const amount = commerce.round(req.body.amount);
  if (!Number.isFinite(amount) || amount<=0) return res.redirect('/admin/customers?error=invalid');
  db.prepare('UPDATE users SET balance=balance+? WHERE id=?').run(amount,req.params.id);
  res.redirect('/admin/customers?charged=1');
});
app.get('/admin/expenses', requireStaff, (req, res) => {
  const expenses = db.prepare('SELECT * FROM expenses ORDER BY expense_date DESC,id DESC LIMIT 200').all();
  res.render('expenses', { title:'المصاريف', expenses });
});
app.post('/admin/expenses', requireStaff, (req, res) => {
  const amount = Number(req.body.amount);
  if (!String(req.body.title||'').trim() || !Number.isFinite(amount) || amount<=0) return res.redirect('/admin/expenses?error=invalid');
  db.prepare('INSERT INTO expenses (title,amount,category,expense_date,notes) VALUES (?,?,?,?,?)').run(String(req.body.title).trim(),amount,String(req.body.category||'other'),String(req.body.expense_date||new Date().toISOString().slice(0,10)),String(req.body.notes||''));
  res.redirect('/admin/expenses?added=1');
});
app.post('/admin/expenses/:id/delete', requireAdmin, (req, res) => { db.prepare('DELETE FROM expenses WHERE id=?').run(req.params.id); res.redirect('/admin/expenses'); });
app.get('/admin/reports', requireStaff, (req, res) => {
  const period = ['day','week','month'].includes(req.query.period) ? req.query.period : 'day';
  const anchor = /^\d{4}-\d{2}-\d{2}$/.test(req.query.anchor||'') ? req.query.anchor : undefined;
  res.render('reports', { title:'التقارير والأرباح', data:reports.report(period,anchor) });
});
app.get('/admin/reports/export', requireStaff, (req, res) => {
  const period = ['day','week','month'].includes(req.query.period) ? req.query.period : 'day';
  const data = reports.report(period,req.query.anchor);
  const lines = [['المنتج','الكمية','المبيعات','الربح الإجمالي'],...data.topProducts.map(p=>[p.name_snapshot,p.qty,p.revenue.toFixed(2),p.profit.toFixed(2)])];
  const csv = '\uFEFF'+lines.map(row=>row.map(v=>`"${String(v).replace(/"/g,'""')}"`).join(',')).join('\n');
  res.setHeader('Content-Type','text/csv; charset=utf-8'); res.setHeader('Content-Disposition',`attachment; filename="aza-report-${data.anchor}.csv"`); res.send(csv);
});

// ---------- Backups ----------
app.get('/admin/backups', requireAdmin, (req,res) => {
  const files = fs.readdirSync(BACKUP_DIR).filter(f=>f.endsWith('.db')).sort().reverse()
    .map(name => ({ name, size: fs.statSync(path.join(BACKUP_DIR,name)).size }));
  res.render('backups', { title:'النسخ الاحتياطية', files, dbPath:process.env.DB_PATH || 'SQLite WAL' });
});
app.post('/admin/backups', requireAdmin, asyncRoute(async (req,res) => { await backup(); res.redirect('/admin/backups?created=1'); }));
app.get('/admin/backups/:file', requireAdmin, (req,res) => {
  const file = path.basename(req.params.file);
  if (!file.endsWith('.db')) return res.status(400).send('ملف غير صالح');
  res.download(path.join(BACKUP_DIR,file));
});

// ---------- PWA ----------
app.get('/manifest.webmanifest', (_req,res) => {
  res.json({ name:'AZA MARKET', short_name:'AZA MARKET', description:'تسوق موادك الغذائية بثقة', start_url:'/', display:'standalone',
    background_color:'#080D0B', theme_color:'#00C853', dir:'rtl', lang:'ar',
    icons:[{src:'/icons/icon-192.png',sizes:'192x192',type:'image/png'},{src:'/icons/icon-512.png',sizes:'512x512',type:'image/png',purpose:'any maskable'}] });
});

app.use((req,res) => res.status(404).render('error',{title:'الصفحة غير موجودة',message:'الرابط الذي تبحث عنه غير متوفر.'}));
app.use((err,req,res,_next) => {
  if (!err.status || err.status >= 500) console.error(err);
  if (res.headersSent) return;
  const message = err.code==='LIMIT_FILE_SIZE' ? 'حجم الصورة كبير جداً (الحد 5MB)' : err.message || 'حدث خطأ غير متوقع';
  if (req.path.startsWith('/api/')) return res.status(err.status || 500).json({ error: message });
  res.status(err.status || 500).render('error',{title:'حدث خطأ',message});
});

dailyBackupIfNeeded();
if (isProduction && developmentSecret) {
  throw new Error('QR_SECRET must be configured with a unique random value before starting AZA MARKET in production.');
}
if (developmentSecret) console.warn('WARNING: QR_SECRET is not set. Configure it before production deployment.');
app.listen(PORT,HOST,()=>console.log(`AZA MARKET running at http://${HOST}:${PORT}`));

module.exports = app;
