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
const { db, transaction, recordAudit, listAudit, backup, dailyBackupIfNeeded, DATA_DIR, UPLOAD_DIR, BACKUP_DIR } = require('./database');
const { saveImage, getImage, isS3Configured, publicBaseUrl } = require('./storage');
const { hashPassword, verifyPassword, randomToken, sha256 } = require('./auth');
const commerce = require('./commerce');
const { qrDataUrl, developmentSecret } = require('./qr');
const reports = require('./reports');
const cashRegister = require('./cash-register.sqlite');
const { PERMISSIONS, normalizePermissions, hasPermission } = require('./staff-permissions');
const { normalizeCouponInput, publicOffers } = require('./coupons');
const { timingSafeStringEqual, safeRedirectPath, csvCell, createRateLimiter } = require('./security');
const { sendMail, isMailerConfigured } = require('./mailer');
const { CASH_AT_HANDOVER_ONLY, isCashAtHandoverOrder } = require('./storefront-payment');
const { uploadBackupToS3, isBackupS3Configured } = require('./backup-remote');
const { mad, num, date, datetime, unitLabels, statusLabels, categoryLabels, orderRef, receiptRef } = require('./format');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const isProduction = process.env.NODE_ENV === 'production';
const SESSION_DAYS = 30;
const DUMMY_PASSWORD_HASH = hashPassword(require('crypto').randomBytes(24).toString('hex'));
const extraImageOrigins = [];
try { if (publicBaseUrl) extraImageOrigins.push(new URL(publicBaseUrl).origin); } catch (_) { console.warn('Invalid S3_PUBLIC_BASE_URL'); }

app.set('view engine', 'ejs');
app.set('views', __dirname);
app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);
app.disable('x-powered-by');

app.use(helmet({
  frameguard: { action: 'deny' },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  hsts: isProduction ? { maxAge: 31536000, includeSubDomains: true } : false,
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      frameAncestors: ["'none'"],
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
  crossOriginResourcePolicy: { policy: 'same-origin' }
}));
app.use(compression());
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: isProduction ? '7d' : 0 }));
// Serve only explicitly allowlisted browser assets stored at the repository root.
const rootBrowserAssets = {
  '/css/app.css': 'css/app.css',
  '/fonts/cairo-arabic-400-normal.woff2': 'cairo-arabic-400-normal.woff2',
  '/fonts/cairo-arabic-600-normal.woff2': 'cairo-arabic-600-normal.woff2',
  '/fonts/cairo-arabic-700-normal.woff2': 'cairo-arabic-700-normal.woff2',
  '/fonts/cairo-arabic-800-normal.woff2': 'cairo-arabic-800-normal.woff2',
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
  const revalidate = url.endsWith('.css') || url.endsWith('.js');
  app.get(url, (_req, res) => res.sendFile(path.join(__dirname, filename), {
    maxAge: isProduction && !revalidate ? '7d' : 0
  }));
}
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '7d', dotfiles: 'deny', setHeaders: res => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox"); } }));

app.get('/health', (_req, res) => {
  try {
    db.prepare('SELECT 1 AS ok').get();
    res.json({ status: 'ok', service: 'aza-market', storage: isS3Configured ? 's3' : 'local', persistent_data: !String(DATA_DIR).startsWith('/tmp'), time: new Date().toISOString() });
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
  res.setHeader('X-Content-Type-Options', 'nosniff');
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
    session = db.prepare(`SELECT s.*,u.name,u.email,u.phone,u.role,u.address,u.active,u.balance,u.permissions,u.email_verified_at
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
    role: session.role, address: session.address, balance: session.balance, email_verified_at: session.email_verified_at,
    permissions: (() => { try { return normalizePermissions(session.permissions); } catch (_) { return []; } })()
  } : null;
  res.locals.user = req.user;
  res.locals.canPermission = permission => hasPermission(req.user, permission);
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
  res.locals.store = db.prepare('SELECT * FROM store_settings WHERE id=1').get() ||
    { store_name:'AZA MARKET', city:'آيت ملول', address:'آيت ملول، المغرب', phone:'0612 34 56 78', email:'hello@azamarket.ma', opening_hours:'يومياً من 08:00 إلى 22:00' };
  if (Math.random() < 0.01) db.prepare("DELETE FROM sessions WHERE expires_at<datetime('now')").run();
  next();
});

function checkCsrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const supplied = req.get('x-csrf-token') || req.body?._csrf;
  if (!timingSafeStringEqual(supplied, req.session.csrf_token)) return res.status(403).send('رمز الحماية غير صالح. حدّث الصفحة وحاول مجدداً.');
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
function requirePermission(permission) {
  return (req, res, next) => requireStaff(req, res, () => {
    if (!hasPermission(req.user, permission)) return res.status(403).render('error', { title: 'غير مسموح', message: 'ليست لديك الصلاحية اللازمة لهذه العملية.' });
    next();
  });
}
function requireAdmin(req, res, next) {
  if (!req.user) return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  if (req.user.role !== 'admin') return res.status(403).render('error', { title: 'غير مسموح', message: 'هذه العملية تتطلب صلاحية المدير.' });
  next();
}
function auditRequest(req, action, entityType, entityId, details = {}) {
  return recordAudit({ actorUserId: req.user?.id, actorName: req.user?.name, actorRole: req.user?.role,
    action, entityType, entityId, details, ipAddress: req.ip });
}

const authRateLimit = createRateLimiter({ windowMs: 15 * 60000, max: 15 });
const orderRateLimit = createRateLimiter({ windowMs: 60 * 60000, json: true,
  max: Math.max(1, Number(process.env.ORDER_RATE_LIMIT_MAX || 20)),
  keyFn: req => `order|${req.user?.id || 'anon'}|${req.ip || 'unknown'}` });
const APP_BASE_URL = String(process.env.APP_BASE_URL || '').replace(/\/$/, '');
function appUrl(req, pathName) { return (APP_BASE_URL || `${req.protocol}://${req.get('host')}`) + pathName; }
function issueAuthToken(userId, purpose, ttlMinutes) {
  const token = randomToken(32);
  db.prepare('UPDATE auth_tokens SET used_at=datetime(\'now\') WHERE user_id=? AND purpose=? AND used_at IS NULL').run(userId, purpose);
  db.prepare('INSERT INTO auth_tokens (user_id,purpose,token_hash,expires_at) VALUES (?,?,?,?)')
    .run(userId, purpose, sha256(token), new Date(Date.now() + ttlMinutes * 60000).toISOString());
  return token;
}
function consumeAuthToken(token, purpose) {
  const row = db.prepare(`SELECT t.*,u.email,u.active FROM auth_tokens t JOIN users u ON u.id=t.user_id
    WHERE t.token_hash=? AND t.purpose=? AND t.used_at IS NULL AND t.expires_at>?`)
    .get(sha256(String(token || '')), purpose, new Date().toISOString());
  if (!row || !row.active) return null;
  const done = db.prepare('UPDATE auth_tokens SET used_at=datetime(\'now\') WHERE id=? AND used_at IS NULL').run(row.id);
  return done.changes ? row : null;
}
async function mailAuthLink(req, user, purpose) {
  const isReset = purpose === 'password_reset';
  const token = issueAuthToken(user.id, purpose, isReset ? 60 : 24 * 60);
  const link = appUrl(req, `${isReset ? '/reset-password' : '/verify-email'}?token=${encodeURIComponent(token)}`);
  await sendMail({ to: user.email,
    subject: isReset ? 'AZA MARKET — إعادة تعيين كلمة المرور' : 'AZA MARKET — تأكيد البريد الإلكتروني',
    text: isReset
      ? `مرحباً ${user.name || ''}\n\nطلبت إعادة تعيين كلمة المرور. الرابط صالح لمدة ساعة واحدة ولمرة واحدة:\n${link}\n\nإلا ما طلبتيش هادشي، تجاهل هاد الإيميل.`
      : `مرحباً ${user.name || ''}\n\nأكّد بريدك الإلكتروني باش تكمل الطلبات في AZA MARKET. الرابط صالح 24 ساعة:\n${link}` });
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
  req.user = { ...user, permissions: (() => { try { return normalizePermissions(user.permissions); } catch (_) { return []; } })() };
}

// ---------- Public storefront ----------
app.get('/', asyncRoute(async (req, res) => {
  const featured = db.prepare(`SELECT p.*,c.name_ar AS category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id
    WHERE p.active=1 ORDER BY p.id LIMIT 8`).all();
  const offerRows = db.prepare(`SELECT * FROM coupons
    WHERE active=1
      AND (starts_at IS NULL OR starts_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      AND (ends_at IS NULL OR ends_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      AND (usage_limit IS NULL OR used_count < usage_limit)
    ORDER BY ends_at IS NULL, ends_at ASC, id DESC LIMIT 6`).all();
  res.render('home', { title: 'AZA MARKET | تسوق يومك بثقة', featured, offers: publicOffers(offerRows) });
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
  const passwordOk = verifyPassword(req.body.password || '', user ? user.password_hash : DUMMY_PASSWORD_HASH);
  if (!user || !passwordOk) {
    return res.status(401).render('login', { title: 'تسجيل الدخول', error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة.', next: req.body.next || '/account' });
  }
  loginUser(req, res, user);
  let target = String(req.body.next || '/account');
  if (target === '/account' && ['admin','staff'].includes(user.role)) {
    const permissions = (() => { try { return normalizePermissions(user.permissions); } catch (_) { return []; } })();
    target = user.role === 'admin' || permissions.includes(PERMISSIONS.REPORTS_VIEW) ? '/admin'
      : permissions.includes(PERMISSIONS.POS) ? '/admin/pos'
      : permissions.includes(PERMISSIONS.ORDERS) ? '/admin/orders'
      : permissions.includes(PERMISSIONS.INVENTORY_READ) ? '/admin/inventory' : '/account';
  }
  res.redirect(safeRedirectPath(target));
});

app.get('/register', (req, res) => res.render('register', { title: 'إنشاء حساب', error: null }));
app.post('/register', authRateLimit, asyncRoute(async (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const phone = String(req.body.phone || '').replace(/[\s-]/g, '');
  const password = String(req.body.password || '');
  const address = String(req.body.address || '').trim();
  let error = null;
  if (name.length < 2) error = 'الاسم الكامل مطلوب.';
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) error = 'البريد الإلكتروني غير صحيح.';
  else if (!/^(\+212|0)[5-7]\d{8}$/.test(phone)) error = 'رقم الهاتف المغربي غير صحيح.';
  else if (password.length < 12) error = 'كلمة المرور يجب أن تحتوي على 12 حرفاً على الأقل.';
  if (error) return res.status(400).render('register', { title: 'إنشاء حساب', error });
  try {
    // Verification is enforced when a mailer is configured. Without SMTP the
    // account is auto-verified so the store never locks customers out with
    // no way to receive the link (documented softer rule).
    const verifiedAt = isMailerConfigured() ? null : new Date().toISOString();
    const result = db.prepare(`INSERT INTO users (name,email,phone,password_hash,role,address,email_verified_at) VALUES (?,?,?,?,'customer',?,?)`)
      .run(name, email, phone, hashPassword(password), address, verifiedAt);
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(result.lastInsertRowid);
    loginUser(req, res, user);
    if (!verifiedAt) { try { await mailAuthLink(req, user, 'email_verify'); } catch (e) { console.error('Verify mail failed:', e.message); } }
    res.redirect('/account');
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return res.status(409).render('register', { title: 'إنشاء حساب', error: 'هذا البريد الإلكتروني مسجل بالفعل.' });
    throw e;
  }
}));

app.get('/forgot-password', (req, res) => res.render('forgot-password', { title: 'نسيت كلمة المرور', sent: false }));
app.post('/forgot-password', authRateLimit, asyncRoute(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const user = db.prepare('SELECT * FROM users WHERE email=? AND active=1').get(email);
  if (user) { try { await mailAuthLink(req, user, 'password_reset'); } catch (e) { console.error('Reset mail failed:', e.message); } }
  // Generic response either way: no account enumeration.
  res.render('forgot-password', { title: 'نسيت كلمة المرور', sent: true });
}));
app.get('/reset-password', (req, res) => res.render('reset-password', { title: 'إعادة تعيين كلمة المرور', token: String(req.query.token || ''), error: null, done: false }));
app.post('/reset-password', authRateLimit, (req, res) => {
  const password = String(req.body.password || '');
  if (password.length < 12) return res.status(400).render('reset-password', { title: 'إعادة تعيين كلمة المرور', token: String(req.body.token || ''), error: 'كلمة المرور يجب أن تحتوي على 12 حرفاً على الأقل.', done: false });
  const row = consumeAuthToken(req.body.token, 'password_reset');
  if (!row) return res.status(400).render('reset-password', { title: 'إعادة تعيين كلمة المرور', token: '', error: 'الرابط غير صالح أو منتهي. اطلب رابطاً جديداً.', done: false });
  transaction(() => {
    db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPassword(password), row.user_id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(row.user_id);
  });
  res.render('reset-password', { title: 'إعادة تعيين كلمة المرور', token: '', error: null, done: true });
});
app.get('/verify-email', (req, res) => {
  const row = consumeAuthToken(req.query.token, 'email_verify');
  if (!row) return res.status(400).render('error', { title: 'رابط غير صالح', message: 'رابط التأكيد غير صالح أو منتهي. سجل الدخول واطلب رابطاً جديداً من حسابك.' });
  db.prepare("UPDATE users SET email_verified_at=datetime('now') WHERE id=?").run(row.user_id);
  res.redirect('/account?verified=1');
});
app.post('/account/resend-verification', requireAuth, authRateLimit, asyncRoute(async (req, res) => {
  if (!req.user.email_verified_at) { try { await mailAuthLink(req, req.user, 'email_verify'); } catch (e) { console.error('Verify mail failed:', e.message); } }
  res.redirect('/account?verification_sent=1');
}));

app.post('/logout', (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha256(req.session.rawToken || req.session.token));
  res.clearCookie('aza_session', { httpOnly: true, sameSite: 'lax', secure: isProduction || req.secure, path: '/' });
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
  if (next.length < 12) return res.redirect('/account?error=weak_password');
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

app.post('/api/coupons/validate', requireAuth, (req, res) => {
  // Subtotal is recomputed from database prices; client totals are never trusted.
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  if (!items.length) throw Object.assign(new Error('السلة فارغة'), { status: 400 });
  let subtotal = 0;
  for (const raw of items) {
    const product = db.prepare('SELECT selling_price FROM products WHERE id=? AND active=1').get(Number(raw.product_id ?? raw.id));
    const quantity = commerce.round(raw.quantity);
    if (!product || !Number.isFinite(quantity) || quantity <= 0 || quantity > 999) {
      throw Object.assign(new Error('أحد المنتجات غير متوفر'), { status: 400 });
    }
    subtotal += product.selling_price * quantity;
  }
  subtotal = commerce.round(subtotal);
  const { coupon, discount } = commerce.quoteCoupon({ code: req.body.code, userId: req.user.id, subtotal });
  const fee = commerce.deliveryFee(subtotal, req.body.fulfillment === 'delivery' ? 'delivery' : 'pickup');
  res.json({ code: coupon.code, subtotal, discount, delivery_fee: fee, total: commerce.round(subtotal - discount + fee) });
});

app.post('/api/orders', requireAuth, orderRateLimit, (req, res) => {
  if (req.user.role === 'customer' && !req.user.email_verified_at) {
    return res.status(403).json({ error: 'خاصك تأكد بريدك الإلكتروني قبل الطلب. شوف حسابك لإعادة إرسال رابط التأكيد.' });
  }
  if (!isCashAtHandoverOrder(req.body)) return res.status(400).json({ error: CASH_AT_HANDOVER_ONLY });
  const result = commerce.createOrder({
    user: req.user, customerName: req.body.customer_name, phone: req.body.phone,
    address: req.body.address, fulfillment: req.body.fulfillment, notes: req.body.notes, items: req.body.items,
    couponCode: req.body.coupon_code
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
app.get('/admin', requirePermission(PERMISSIONS.REPORTS_VIEW), (req, res) => res.render('dashboard', { title: 'لوحة التحكم', data: reports.dashboard() }));
app.get('/admin/products', requirePermission(PERMISSIONS.PRODUCTS_MANAGE), (req, res) => {
  const products = db.prepare(`SELECT p.*,c.name_ar AS category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id ORDER BY p.id DESC`).all();
  res.render('admin-products', { title: 'المنتجات', products, error: req.query.error });
});
app.get('/admin/products/new', requirePermission(PERMISSIONS.PRODUCTS_MANAGE), (req, res) => res.render('product-form', { title: 'إضافة منتج', product: null }));
app.get('/admin/products/:id/edit', requirePermission(PERMISSIONS.PRODUCTS_MANAGE), (req, res) => {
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

app.post('/admin/products', requirePermission(PERMISSIONS.PRODUCTS_MANAGE), upload.single('image'), checkCsrf, asyncRoute(async (req, res) => {
  try {
    const f = productFields(req); validateProduct(f);
    if (f.stock > 0 && !hasPermission(req.user, PERMISSIONS.INVENTORY_ADJUST)) {
      return res.status(403).render('error', { title: 'غير مسموح', message: 'تحتاج إلى صلاحية تعديل المخزون لإضافة رصيد افتتاحي للمنتج.' });
    }
    const image = req.file ? await saveImage(req.file) : (db.prepare('SELECT image FROM categories WHERE id=?').get(f.category_id)?.image || '');
    const productId = transaction(() => {
      const result = db.prepare(`INSERT INTO products (sku,barcode,name_ar,name_fr,description,category_id,image,purchase_price,selling_price,stock,unit,low_stock_threshold,expiry_date,active)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(f.sku,f.barcode,f.name_ar,f.name_fr,f.description,f.category_id,image,f.purchase_price,f.selling_price,f.stock,f.unit,f.low_stock_threshold,f.expiry_date,f.active);
      if (f.stock > 0) db.prepare(`INSERT INTO stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,note)
        VALUES (?,'adjustment',?,?,0,'manual','رصيد افتتاحي عند إضافة المنتج')`).run(result.lastInsertRowid,f.stock,f.stock);
      auditRequest(req, 'product.created', 'product', result.lastInsertRowid, { sku: f.sku, name: f.name_ar, initialStock: f.stock });
      return result.lastInsertRowid;
    });
    res.redirect('/admin/products?created=1');
  } catch (e) {
    if (process.env.NODE_ENV === 'test') console.error('PRODUCT CREATE FAILED:', e.message);
    res.status(e.status || 400).render('admin-products', { title: 'المنتجات', products: db.prepare('SELECT p.*,c.name_ar category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id ORDER BY p.id DESC').all(), error: e.message });
  }
}));
app.post('/admin/products/:id/edit', requirePermission(PERMISSIONS.PRODUCTS_MANAGE), upload.single('image'), checkCsrf, asyncRoute(async (req, res) => {
  try {
    const old = db.prepare('SELECT * FROM products WHERE id=?').get(req.params.id);
    if (!old) return res.status(404).send('المنتج غير موجود');
    const f = productFields(req); validateProduct(f);
    if (f.stock !== old.stock && !hasPermission(req.user, PERMISSIONS.INVENTORY_ADJUST)) {
      return res.status(403).render('error', { title: 'غير مسموح', message: 'تحتاج إلى صلاحية تعديل المخزون لتغيير كمية المنتج.' });
    }
    if (f.stock < old.reserved) throw Object.assign(new Error('لا يمكن أن يكون المخزون أقل من الكمية المحجوزة'), { status: 400 });
    const image = req.file ? await saveImage(req.file) : old.image;
    transaction(() => {
      const result = db.prepare(`UPDATE products SET sku=?,barcode=?,name_ar=?,name_fr=?,description=?,category_id=?,image=?,purchase_price=?,selling_price=?,stock=?,unit=?,low_stock_threshold=?,expiry_date=?,active=?,updated_at=datetime('now') WHERE id=? AND stock=? AND reserved=?`)
        .run(f.sku,f.barcode,f.name_ar,f.name_fr,f.description,f.category_id,image,f.purchase_price,f.selling_price,f.stock,f.unit,f.low_stock_threshold,f.expiry_date,f.active,req.params.id,old.stock,old.reserved);
      if (!result.changes) throw Object.assign(new Error('تغيرت بيانات المنتج أثناء التعديل. حدّث الصفحة وحاول مجدداً.'), { status: 409 });
      if (f.stock !== old.stock) db.prepare(`INSERT INTO stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,note)
        VALUES (?,'adjustment',?,?,?,'manual','تعديل يدوي للمخزون')`).run(req.params.id,commerce.round(f.stock-old.stock),f.stock,old.reserved);
      auditRequest(req, 'product.updated', 'product', req.params.id, { sku: f.sku, name: f.name_ar, stockChanged: f.stock !== old.stock });
    });
    res.redirect('/admin/products?updated=1');
  } catch (e) {
    if (process.env.NODE_ENV === 'test') console.error('PRODUCT UPDATE FAILED:', e.message);
    res.status(e.status || 400).render('product-form', { title: 'تعديل منتج', product: db.prepare('SELECT * FROM products WHERE id=?').get(req.params.id), error: e.message });
  }
}));
app.post('/admin/products/:id/archive', requireAdmin, (req, res) => {
  try {
    transaction(() => {
      const result = db.prepare('UPDATE products SET active=0,updated_at=datetime(\'now\') WHERE id=?').run(req.params.id);
      if (result.changes) auditRequest(req, 'product.archived', 'product', req.params.id);
    });
    res.redirect('/admin/products?archived=1');
  } catch (error) {
    res.redirect('/admin/products?error=' + encodeURIComponent(error.message));
  }
});
app.post('/admin/products/:id/stock', requirePermission(PERMISSIONS.INVENTORY_ADJUST), (req, res) => {
  try {
    const delta = commerce.round(req.body.delta);
    if (!Number.isFinite(delta) || delta === 0) throw new Error('قيمة التعديل غير صحيحة');
    transaction(() => {
      // Read after acquiring the SQLite write lock so concurrent adjustments cannot use stale stock.
      const p = db.prepare('SELECT * FROM products WHERE id=?').get(req.params.id);
      if (!p) throw new Error('المنتج غير موجود');
      const next = commerce.round(p.stock + delta);
      if (next < p.reserved || next < 0) throw new Error('التعديل سيخفض المخزون عن الكمية المحجوزة');
      const updated = db.prepare("UPDATE products SET stock=?,updated_at=datetime('now') WHERE id=? AND stock=? AND reserved=?")
        .run(next,p.id,p.stock,p.reserved);
      if (!updated.changes) throw Object.assign(new Error('تغير المخزون أثناء التعديل. حدّث الصفحة وحاول مجدداً.'), { status: 409 });
      db.prepare(`INSERT INTO stock_movements (product_id,type,quantity,stock_after,reserved_after,reference_type,note) VALUES (?,'adjustment',?,?,?,'manual',?)`)
        .run(p.id,delta,next,p.reserved,String(req.body.note || 'تسوية مخزون'));
      auditRequest(req, 'inventory.stock_adjusted', 'product', p.id, { delta, stockAfter: next });
    });
    res.redirect('/admin/inventory?updated=1');
  } catch (e) { res.redirect('/admin/inventory?error='+encodeURIComponent(e.message)); }
});

// ---------- Orders and picking ----------
app.get('/admin/orders', requirePermission(PERMISSIONS.ORDERS), (req, res) => {
  const status = String(req.query.status || '');
  const orders = db.prepare(`SELECT * FROM orders ${status ? 'WHERE status=?' : ''} ORDER BY id DESC LIMIT 200`).all(...(status ? [status] : []));
  res.render('orders', { title: 'الطلبات', orders, status });
});
app.get('/admin/orders/:id', requirePermission(PERMISSIONS.ORDERS), asyncRoute(async (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!order) return res.status(404).render('error', { title: 'غير موجود', message: 'الطلب غير موجود.' });
  const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(order.id);
  const events = db.prepare('SELECT * FROM order_events WHERE order_id=? ORDER BY id').all(order.id);
  const qr = order.qr_token ? await qrDataUrl(order.qr_token) : null;
  res.render('order-detail', { title: `الطلب ${order.order_number}`, order, items, events, qr });
}));
app.post('/admin/orders/:id/action', requirePermission(PERMISSIONS.ORDERS), (req, res) => {
  const id = Number(req.params.id); const actor = req.user.name; const action = req.body.action;
  try {
    transaction(() => {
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
      auditRequest(req, 'order.' + action, 'order', id, { statusAction: action });
    });
    res.redirect('/admin/orders/'+id);
  } catch (e) { res.redirect('/admin/orders/'+id+'?error='+encodeURIComponent(e.message)); }
});
app.get('/admin/picking', requirePermission(PERMISSIONS.ORDERS), (req, res) => {
  const orders = db.prepare("SELECT * FROM orders WHERE status IN ('CONFIRMED','PREPARING') ORDER BY confirmed_at,id").all();
  orders.forEach(o => {
    const stats = db.prepare('SELECT COUNT(*) AS total,COALESCE(SUM(reviewed),0) AS reviewed FROM order_items WHERE order_id=?').get(o.id);
    o.item_count = stats.total; o.reviewed_count = stats.reviewed;
  });
  res.render('picking', { title: 'فرز الطلبات', orders });
});
app.get('/admin/picking/:id', requirePermission(PERMISSIONS.ORDERS), (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!order) return res.status(404).render('error', { title: 'غير موجود', message: 'الطلب غير موجود.' });
  const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(order.id);
  res.render('picking-detail', { title: `فرز ${order.order_number}`, order, items });
});
app.post('/admin/picking/:id', requirePermission(PERMISSIONS.ORDERS), (req, res) => {
  try {
    const rows = (Array.isArray(req.body.rows) ? req.body.rows : []).map(r => ({ id:r.id, actual:r.actual, missing_reason:r.missing_reason }));
    transaction(() => {
      commerce.updatePicking(Number(req.params.id), rows, req.user.name);
      auditRequest(req, 'order.picking_updated', 'order', req.params.id, { reviewedItems: rows.length });
    });
    res.redirect('/admin/picking/'+req.params.id+'?saved=1');
  } catch (e) { res.redirect('/admin/picking/'+req.params.id+'?error='+encodeURIComponent(e.message)); }
});

// ---------- QR scanner ----------
app.get('/admin/scanner', requirePermission(PERMISSIONS.SCANNER), (req, res) => res.render('scanner', { title: 'ماسح QR' }));
app.post('/api/admin/scan', requirePermission(PERMISSIONS.SCANNER), (req, res) => {
  try {
    const order = commerce.scanOrder(String(req.body.token || '').trim());
    const count = db.prepare('SELECT COALESCE(SUM(quantity_actual),0) AS count FROM order_items WHERE order_id=?').get(order.id).count;
    res.json({ id:order.id, order_number:order.order_number, status:order.status, fulfillment:order.fulfillment,
      total:order.total, item_count:count, customer_name:order.customer_name, already_delivered:false });
  } catch (e) { res.status(e.status || 400).json({ error:e.message }); }
});
app.post('/api/admin/scan/confirm', requirePermission(PERMISSIONS.SCANNER), (req, res) => {
  try {
    const token = String(req.body.token || '').trim();
    const result = transaction(() => {
      const order = commerce.scanOrder(token);
      const finalized = commerce.finalizeOrder(order.id, req.user.name, true);
      auditRequest(req, 'order.delivered_via_qr', 'order', order.id, { saleId: finalized.sale_id, receiptNumber: finalized.receipt_number });
      return finalized;
    });
    res.json({ ok:true, ...result });
  } catch (e) { res.status(e.status || 400).json({ error:e.message }); }
});

// ---------- Inventory ----------
app.get('/admin/inventory', requirePermission(PERMISSIONS.INVENTORY_READ), (req, res) => {
  const products = db.prepare(`SELECT p.*,c.name_ar category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.active=1 ORDER BY (p.stock-p.reserved) ASC`).all();
  const movements = db.prepare(`SELECT m.*,p.name_ar FROM stock_movements m LEFT JOIN products p ON p.id=m.product_id ORDER BY m.id DESC LIMIT 100`).all();
  res.render('inventory', { title: 'المخزون', products, movements, error:req.query.error });
});

// ---------- POS ----------
app.get('/admin/pos', requirePermission(PERMISSIONS.POS), (req, res) => {
  const products = db.prepare('SELECT * FROM products WHERE active=1 ORDER BY name_ar').all();
  const customers = db.prepare("SELECT id,name,phone FROM users WHERE role='customer' AND active=1 ORDER BY name").all();
  res.render('pos', { title: 'نقطة البيع', products, customers });
});
app.post('/api/admin/pos', requirePermission(PERMISSIONS.POS), (req, res) => {
  try {
    const sale = commerce.createPosSale({
      items:req.body.items, paid:req.body.paid, discount:req.body.discount,
      customerId:req.body.customer_id || null, cashierName:req.user.name, paymentMethod:req.body.payment_method || 'cash',
      idempotencyKey:req.body.idempotency_key,
      audit: created => auditRequest(req, 'sale.created', 'sale', created.id, { total: created.total, receiptNumber: created.receipt_number })
    });
    res.status(sale.replayed ? 200 : 201).json(sale);
  } catch (e) { res.status(e.status || 400).json({ error:e.message }); }
});
app.get('/admin/sales', requirePermission(PERMISSIONS.CASH), (req, res) => {
  const sales = db.prepare('SELECT s.*,u.name AS customer_name FROM sales s LEFT JOIN users u ON u.id=s.customer_id ORDER BY s.id DESC LIMIT 200').all();
  res.render('sales', { title: 'المبيعات', sales });
});
app.get('/admin/sales/:id', requirePermission(PERMISSIONS.CASH), (req, res) => {
  const sale = db.prepare('SELECT s.*,u.name AS customer_name,o.order_number FROM sales s LEFT JOIN users u ON u.id=s.customer_id LEFT JOIN orders o ON o.id=s.order_id WHERE s.id=?').get(req.params.id);
  if (!sale) return res.status(404).render('error', { title:'غير موجود', message:'البيع غير موجود.' });
  const items = db.prepare('SELECT * FROM sale_items WHERE sale_id=?').all(sale.id);
  const returns = db.prepare('SELECT * FROM sale_returns WHERE sale_id=?').all(sale.id);
  res.render('receipt', { title:`إيصال ${sale.receipt_number}`, sale, items, returns });
});
app.post('/admin/sales/:id/return', requirePermission(PERMISSIONS.CASH), (req, res) => {
  try {
    commerce.returnSale(
      Number(req.params.id), Number(req.body.product_id), Number(req.body.quantity),
      req.body.reason, req.body.restock==='1', req.user.name,
      result => auditRequest(req, 'sale.returned', 'sale', req.params.id, {
        productId: Number(req.body.product_id), quantity: Number(req.body.quantity),
        amount: result.amount, restocked: req.body.restock==='1', refundMethod: req.body.refund_method || 'unknown'
      }), req.body.refund_method || 'unknown'
    );
    res.redirect('/admin/sales/'+req.params.id+'?returned=1');
  } catch (e) { res.redirect('/admin/sales/'+req.params.id+'?error='+encodeURIComponent(e.message)); }
});

// ---------- Cash register (SQLite demo runtime) ----------
app.get('/admin/cash', requirePermission(PERMISSIONS.CASH), (req, res) => {
  const session = cashRegister.getOpenSession();
  const recent = db.prepare('SELECT * FROM cash_sessions ORDER BY id DESC LIMIT 15').all();
  const movements = session ? db.prepare('SELECT * FROM cash_movements WHERE session_id=? ORDER BY id DESC LIMIT 30').all(session.id) : [];
  res.render('cash-register', { title:'الصندوق والورديات', session, recent, movements });
});
app.post('/admin/cash/open', requirePermission(PERMISSIONS.CASH), (req, res) => {
  try {
    cashRegister.openSession({ openingCash:req.body.opening_cash, actorUserId:req.user.id,
      audit: row => auditRequest(req,'cash.session_opened','cash_session',row.id,{ openingCash:row.opening_cash }) });
    res.redirect('/admin/cash?opened=1');
  } catch (e) { res.redirect('/admin/cash?error='+encodeURIComponent(e.message)); }
});
app.post('/admin/cash/movement', requirePermission(PERMISSIONS.CASH), (req, res) => {
  try {
    cashRegister.recordMovement({ sessionId:Number(req.body.session_id), direction:req.body.direction,
      amount:req.body.amount, reason:req.body.reason, actorUserId:req.user.id,
      audit: row => auditRequest(req,'cash.movement_recorded','cash_movement',row.id,{ direction:row.direction,amount:row.amount,reason:row.reason }) });
    res.redirect('/admin/cash?movement=1');
  } catch (e) { res.redirect('/admin/cash?error='+encodeURIComponent(e.message)); }
});
app.post('/admin/cash/close', requirePermission(PERMISSIONS.CASH), (req, res) => {
  try {
    cashRegister.closeSession({ sessionId:Number(req.body.session_id), countedCash:req.body.counted_cash, actorUserId:req.user.id,
      audit: row => auditRequest(req,'cash.session_closed','cash_session',row.id,{ expectedCash:row.expected_cash,countedCash:row.closing_cash,variance:row.variance }) });
    res.redirect('/admin/cash?closed=1');
  } catch (e) { res.redirect('/admin/cash?error='+encodeURIComponent(e.message)); }
});

// ---------- Suppliers and purchasing ----------
app.get('/admin/suppliers', requirePermission(PERMISSIONS.SUPPLIERS_MANAGE), (req, res) => {
  const suppliers = db.prepare('SELECT * FROM suppliers ORDER BY name').all();
  const payments = db.prepare('SELECT sp.*,s.name supplier_name FROM supplier_payments sp JOIN suppliers s ON s.id=sp.supplier_id ORDER BY sp.id DESC LIMIT 50').all();
  res.render('suppliers', { title:'الموردون', suppliers, payments });
});
app.post('/admin/suppliers', requirePermission(PERMISSIONS.SUPPLIERS_MANAGE), (req, res) => {
  const name = String(req.body.name||'').trim();
  if (name.length < 2 || name.length > 120) return res.redirect('/admin/suppliers?error=invalid');
  transaction(() => {
    const result = db.prepare('INSERT INTO suppliers (name,phone,address,notes) VALUES (?,?,?,?)')
      .run(name,String(req.body.phone||''),String(req.body.address||''),String(req.body.notes||''));
    auditRequest(req, 'supplier.created', 'supplier', result.lastInsertRowid, { name });
  });
  res.redirect('/admin/suppliers');
});
app.post('/admin/suppliers/:id/payment', requirePermission(PERMISSIONS.SUPPLIERS_MANAGE), (req, res) => {
  const amount = commerce.round(req.body.amount);
  if (!Number.isFinite(amount) || amount<=0) return res.redirect('/admin/suppliers?error=invalid');
  try {
    transaction(() => {
      const supplier = db.prepare('SELECT * FROM suppliers WHERE id=?').get(req.params.id);
      if (!supplier) throw Object.assign(new Error('المورد غير موجود'), { status: 404 });
      if (amount > Math.max(0, commerce.round(supplier.balance))) {
        throw Object.assign(new Error('المبلغ أكبر من الدين المتبقي للمورد'), { status: 409 });
      }
      const method = String(req.body.method || 'cash').toLowerCase();
      if (!['cash','card','bank','other'].includes(method)) throw Object.assign(new Error('طريقة الأداء غير صالحة'), { status: 400 });
      if (method === 'cash' && !db.prepare("SELECT id FROM cash_sessions WHERE status='open' LIMIT 1").get()) {
        throw Object.assign(new Error('يجب فتح وردية الصندوق قبل أداء المورد نقداً'), { status: 409 });
      }
      db.prepare('INSERT INTO supplier_payments (supplier_id,amount,method,note) VALUES (?,?,?,?)').run(supplier.id,amount,method,String(req.body.note||''));
      db.prepare('UPDATE suppliers SET balance=balance-? WHERE id=?').run(amount,supplier.id);
      auditRequest(req, 'supplier.payment_recorded', 'supplier', supplier.id, { amount, method });
    });
    res.redirect('/admin/suppliers?paid=1');
  } catch (e) {
    res.redirect('/admin/suppliers?error='+encodeURIComponent(e.message));
  }
});
app.get('/admin/purchases', requirePermission(PERMISSIONS.PURCHASES_MANAGE), (req, res) => {
  const suppliers = db.prepare('SELECT * FROM suppliers WHERE active=1 ORDER BY name').all();
  const products = db.prepare('SELECT * FROM products WHERE active=1 ORDER BY name_ar').all();
  const purchases = db.prepare('SELECT p.*,s.name supplier_name FROM purchases p JOIN suppliers s ON s.id=p.supplier_id ORDER BY p.id DESC').all();
  res.render('purchases', { title:'المشتريات', suppliers, products, purchases });
});
app.post('/admin/purchases', requirePermission(PERMISSIONS.PURCHASES_MANAGE), (req, res) => {
  try {
    const rows = Array.isArray(req.body.items) ? req.body.items : [];
    commerce.receivePurchase({
      supplierId:Number(req.body.supplier_id), reference:String(req.body.reference||''),
      paid:Number(req.body.paid||0), paidMethod:req.body.paid_method || 'cash', notes:req.body.notes, items:rows,
      audit: purchase => auditRequest(req, 'purchase.received', 'purchase', purchase.id, {
        total: purchase.total, balance: purchase.balance, itemCount: rows.length
      })
    });
    res.redirect('/admin/purchases?received=1');
  } catch (e) { res.redirect('/admin/purchases?error='+encodeURIComponent(e.message)); }
});

// ---------- Customers, expenses, reports ----------
app.get('/admin/customers', requirePermission(PERMISSIONS.CUSTOMERS_MANAGE), (req, res) => {
  const customers = db.prepare(`SELECT u.id,u.name,u.email,u.phone,u.role,u.address,u.active,u.balance,u.permissions,u.email_verified_at,u.created_at,COUNT(o.id) AS orders_count,COALESCE(SUM(CASE WHEN o.status='DELIVERED' THEN o.total ELSE 0 END),0) AS spent
    FROM users u LEFT JOIN orders o ON o.user_id=u.id WHERE u.role='customer' GROUP BY u.id ORDER BY u.id DESC`).all();
  const payments = db.prepare('SELECT cp.*,u.name customer_name FROM customer_payments cp JOIN users u ON u.id=cp.customer_id ORDER BY cp.id DESC LIMIT 50').all();
  res.render('customers', { title:'العملاء', customers, payments });
});
app.post('/admin/customers/:id/payment', requirePermission(PERMISSIONS.CUSTOMERS_MANAGE), (req, res) => {
  const amount = commerce.round(req.body.amount);
  if (!Number.isFinite(amount) || amount<=0) return res.redirect('/admin/customers?error=invalid');
  transaction(() => {
    const customer = db.prepare("SELECT id,name,email,phone,role,address,active,balance,permissions,created_at FROM users WHERE id=? AND role='customer'").get(req.params.id);
    if (!customer) throw new Error('العميل غير موجود');
    const method = String(req.body.method || 'cash').toLowerCase();
    if (!['cash','card','bank','other'].includes(method)) throw Object.assign(new Error('طريقة الأداء غير صالحة'), { status: 400 });
    if (method === 'cash' && !db.prepare("SELECT id FROM cash_sessions WHERE status='open' LIMIT 1").get()) {
      throw Object.assign(new Error('يجب فتح وردية الصندوق قبل تحصيل المبلغ نقداً'), { status: 409 });
    }
    db.prepare('INSERT INTO customer_payments (customer_id,amount,method,note) VALUES (?,?,?,?)').run(customer.id,amount,method,String(req.body.note||''));
    db.prepare('UPDATE users SET balance=balance-? WHERE id=?').run(amount,customer.id);
    auditRequest(req, 'customer.payment_recorded', 'customer', customer.id, { amount, method });
  });
  res.redirect('/admin/customers?paid=1');
});
app.post('/admin/customers/:id/charge', requirePermission(PERMISSIONS.CUSTOMERS_MANAGE), (req, res) => {
  const amount = commerce.round(req.body.amount);
  if (!Number.isFinite(amount) || amount<=0) return res.redirect('/admin/customers?error=invalid');
  transaction(() => {
    const result = db.prepare("UPDATE users SET balance=balance+? WHERE id=? AND role='customer'").run(amount,req.params.id);
    if (!result.changes) throw new Error('العميل غير موجود');
    auditRequest(req, 'customer.balance_charged', 'customer', req.params.id, { amount });
  });
  res.redirect('/admin/customers?charged=1');
});
app.get('/admin/expenses', requirePermission(PERMISSIONS.EXPENSES_MANAGE), (req, res) => {
  const expenses = db.prepare('SELECT * FROM expenses ORDER BY expense_date DESC,id DESC LIMIT 200').all();
  res.render('expenses', { title:'المصاريف', expenses });
});
app.post('/admin/expenses', requirePermission(PERMISSIONS.EXPENSES_MANAGE), (req, res) => {
  const amount = Number(req.body.amount);
  if (!String(req.body.title||'').trim() || !Number.isFinite(amount) || amount<=0) return res.redirect('/admin/expenses?error=invalid');
  const title = String(req.body.title).trim();
  transaction(() => {
    const method = String(req.body.payment_method || 'unknown').toLowerCase();
    if (!['cash','card','bank','other','unknown'].includes(method)) throw Object.assign(new Error('طريقة أداء المصروف غير صالحة'), { status: 400 });
    if (method === 'cash' && !db.prepare("SELECT id FROM cash_sessions WHERE status='open' LIMIT 1").get()) {
      throw Object.assign(new Error('يجب فتح وردية الصندوق قبل تسجيل مصروف نقدي'), { status: 409 });
    }
    const result = db.prepare('INSERT INTO expenses (title,amount,category,expense_date,payment_method,notes) VALUES (?,?,?,?,?,?)').run(title,amount,String(req.body.category||'other'),String(req.body.expense_date||new Date().toISOString().slice(0,10)),method,String(req.body.notes||''));
    auditRequest(req, 'expense.created', 'expense', result.lastInsertRowid, { amount, category: String(req.body.category||'other'), paymentMethod: method });
  });
  res.redirect('/admin/expenses?added=1');
});
app.post('/admin/expenses/:id/delete', requireAdmin, (req, res) => {
  const expense = db.prepare('SELECT id,title,amount FROM expenses WHERE id=?').get(req.params.id);
  if (expense) transaction(() => {
    db.prepare('DELETE FROM expenses WHERE id=?').run(expense.id);
    auditRequest(req, 'expense.deleted', 'expense', expense.id, { title: expense.title, amount: expense.amount });
  });
  res.redirect('/admin/expenses');
});

app.get('/admin/coupons', requirePermission(PERMISSIONS.COUPONS_MANAGE), (req, res) => {
  const coupons = db.prepare('SELECT * FROM coupons ORDER BY active DESC,id DESC').all();
  const editing = req.query.edit ? db.prepare('SELECT * FROM coupons WHERE id=?').get(Number(req.query.edit)) : null;
  res.render('coupons', { title: 'الكوبونات والعروض', coupons, editing, error: req.query.error || null });
});
function couponFields(req) { return normalizeCouponInput(req.body); }
app.post('/admin/coupons', requirePermission(PERMISSIONS.COUPONS_MANAGE), (req, res) => {
  try {
    const f = couponFields(req);
    const result = db.prepare(`INSERT INTO coupons
      (code,description,discount_type,discount_value,min_subtotal,max_discount,starts_at,ends_at,usage_limit,per_customer_limit,active,created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(f.code, f.description, f.discount_type, f.discount_value, f.min_subtotal,
      f.max_discount, f.starts_at, f.ends_at, f.usage_limit, f.per_customer_limit, f.active ? 1 : 0, req.user.id);
    auditRequest(req, 'coupon.created', 'coupon', result.lastInsertRowid, { code: f.code, discount_type: f.discount_type, discount_value: f.discount_value });
    res.redirect('/admin/coupons?created=1');
  } catch (e) {
    const message = /UNIQUE/.test(e.message) ? 'رمز الكوبون مستعمل من قبل' : e.message;
    res.redirect('/admin/coupons?error=' + encodeURIComponent(message));
  }
});
app.post('/admin/coupons/:id/edit', requirePermission(PERMISSIONS.COUPONS_MANAGE), (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!db.prepare('SELECT id FROM coupons WHERE id=?').get(id)) throw Object.assign(new Error('الكوبون غير موجود'), { status: 404 });
    const f = couponFields(req);
    db.prepare(`UPDATE coupons SET code=?,description=?,discount_type=?,discount_value=?,min_subtotal=?,max_discount=?,
      starts_at=?,ends_at=?,usage_limit=?,per_customer_limit=?,active=?,updated_at=datetime('now') WHERE id=?`)
      .run(f.code, f.description, f.discount_type, f.discount_value, f.min_subtotal, f.max_discount, f.starts_at,
        f.ends_at, f.usage_limit, f.per_customer_limit, f.active ? 1 : 0, id);
    auditRequest(req, 'coupon.updated', 'coupon', id, { code: f.code, active: f.active });
    res.redirect('/admin/coupons?updated=1');
  } catch (e) {
    const message = /UNIQUE/.test(e.message) ? 'رمز الكوبون مستعمل من قبل' : e.message;
    res.redirect('/admin/coupons?error=' + encodeURIComponent(message));
  }
});
app.post('/admin/coupons/:id/toggle', requirePermission(PERMISSIONS.COUPONS_MANAGE), (req, res) => {
  const id = Number(req.params.id);
  const coupon = db.prepare('SELECT * FROM coupons WHERE id=?').get(id);
  if (!coupon) return res.redirect('/admin/coupons?error=' + encodeURIComponent('الكوبون غير موجود'));
  db.prepare("UPDATE coupons SET active=?,updated_at=datetime('now') WHERE id=?").run(coupon.active ? 0 : 1, id);
  auditRequest(req, coupon.active ? 'coupon.disabled' : 'coupon.enabled', 'coupon', id, { code: coupon.code });
  res.redirect('/admin/coupons?updated=1');
});
app.get('/admin/reports', requirePermission(PERMISSIONS.REPORTS_VIEW), (req, res) => {
  const period = ['day','week','month'].includes(req.query.period) ? req.query.period : 'day';
  const anchor = /^\d{4}-\d{2}-\d{2}$/.test(req.query.anchor||'') ? req.query.anchor : undefined;
  res.render('reports', { title:'التقارير والأرباح', data:reports.report(period,anchor) });
});
app.get('/admin/reports/export', requirePermission(PERMISSIONS.REPORTS_VIEW), (req, res) => {
  const period = ['day','week','month'].includes(req.query.period) ? req.query.period : 'day';
  const data = reports.report(period,req.query.anchor);
  const lines = [['المنتج','الكمية','المبيعات','الربح الإجمالي'],...data.topProducts.map(p=>[p.name_snapshot,p.qty,p.revenue.toFixed(2),p.profit.toFixed(2)])];
  const csv = '\uFEFF'+lines.map(row=>row.map(csvCell).join(',')).join('\n');
  res.setHeader('Content-Type','text/csv; charset=utf-8'); res.setHeader('Content-Disposition',`attachment; filename="aza-report-${data.anchor}.csv"`); res.send(csv);
});

app.get('/admin/audit', requireAdmin, (req, res) => {
  const entries = listAudit({ limit: 200, query: req.query.q || '' });
  res.render('audit-log', { title: 'سجل تدقيق العمليات', entries, search: String(req.query.q || '').slice(0, 120) });
});

// ---------- Staff administration (administrator only) ----------
const STAFF_PERMISSION_LABELS = Object.freeze({
  [PERMISSIONS.POS]: 'نقطة البيع',
  [PERMISSIONS.CASH]: 'الصندوق والمبيعات',
  [PERMISSIONS.ORDERS]: 'الطلبات وفرزها',
  [PERMISSIONS.SCANNER]: 'ماسح QR وتسليم الطلبات',
  [PERMISSIONS.INVENTORY_READ]: 'عرض المخزون',
  [PERMISSIONS.INVENTORY_ADJUST]: 'تعديل المخزون',
  [PERMISSIONS.PRODUCTS_MANAGE]: 'إدارة المنتجات',
  [PERMISSIONS.SUPPLIERS_MANAGE]: 'إدارة الموردين',
  [PERMISSIONS.PURCHASES_MANAGE]: 'المشتريات',
  [PERMISSIONS.CUSTOMERS_MANAGE]: 'إدارة الزبائن والأرصدة',
  [PERMISSIONS.EXPENSES_MANAGE]: 'المصاريف',
  [PERMISSIONS.REPORTS_VIEW]: 'التقارير والأرباح',
  [PERMISSIONS.COUPONS_MANAGE]: 'الكوبونات والعروض'
});
function staffFormData(error = null) {
  const staff = db.prepare("SELECT id,name,email,phone,role,permissions,active,created_at FROM users WHERE role IN ('staff','admin') ORDER BY role DESC,name,id").all()
    .map(person => ({ ...person, permissions: (() => { try { return normalizePermissions(person.permissions); } catch (_) { return []; } })() }));
  return { title: 'إدارة الموظفين', staff, permissionLabels: STAFF_PERMISSION_LABELS, allPermissions: Object.values(PERMISSIONS), error };
}
app.get('/admin/staff', requireAdmin, (_req, res) => res.render('staff-management', staffFormData()));
app.post('/admin/staff', requireAdmin, (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const phone = String(req.body.phone || '').trim();
    const password = String(req.body.password || '');
    const permissions = normalizePermissions(req.body.permissions ?? []);
    if (name.length < 2 || name.length > 120) throw new Error('الاسم يجب أن يكون بين حرفين و120 حرفاً.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new Error('البريد الإلكتروني غير صحيح.');
    if (phone.length < 8 || phone.length > 32) throw new Error('رقم الهاتف غير صحيح.');
    if (password.length < 12 || password.length > 256) throw new Error('كلمة المرور يجب أن تكون بين 12 و256 حرفاً.');
    transaction(() => {
      const result = db.prepare("INSERT INTO users (name,email,phone,password_hash,role,permissions,email_verified_at) VALUES (?,?,?,?,'staff',?,datetime('now'))")
        .run(name,email,phone,hashPassword(password),JSON.stringify(permissions));
      auditRequest(req, 'staff.created', 'user', result.lastInsertRowid, { permissions });
    });
    res.redirect('/admin/staff?created=1');
  } catch (error) {
    const message = String(error.message).includes('UNIQUE') ? 'هذا البريد الإلكتروني مسجل من قبل.' : error.message;
    res.status(400).render('staff-management', staffFormData(message));
  }
});
app.post('/admin/staff/:id', requireAdmin, (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('رقم الموظف غير صالح.');
    const current = db.prepare("SELECT id,role,active FROM users WHERE id=?").get(id);
    if (!current || current.role !== 'staff') throw new Error('يمكن تعديل حسابات الموظفين فقط.');
    const name = String(req.body.name || '').trim();
    const phone = String(req.body.phone || '').trim();
    const permissions = normalizePermissions(req.body.permissions ?? []);
    if (name.length < 2 || name.length > 120 || phone.length < 8 || phone.length > 32) throw new Error('الاسم أو رقم الهاتف غير صالح.');
    transaction(() => {
      db.prepare('UPDATE users SET name=?,phone=?,permissions=? WHERE id=? AND role=\'staff\'').run(name,phone,JSON.stringify(permissions),id);
      if (req.body.active !== '1') {
        db.prepare('UPDATE users SET active=0 WHERE id=?').run(id);
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      } else db.prepare('UPDATE users SET active=1 WHERE id=?').run(id);
      if (req.body.password) {
        const password = String(req.body.password);
        if (password.length < 12 || password.length > 256) throw new Error('كلمة المرور الجديدة يجب أن تكون بين 12 و256 حرفاً.');
        db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPassword(password),id);
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      }
      auditRequest(req, 'staff.updated', 'user', id, { permissions, active: req.body.active === '1', passwordChanged: Boolean(req.body.password) });
    });
    res.redirect('/admin/staff?updated=1');
  } catch (error) {
    res.status(400).render('staff-management', staffFormData(error.message));
  }
});
app.post('/admin/staff/:id/deactivate', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).render('staff-management', staffFormData('رقم الموظف غير صالح.'));
  if (id === req.user.id) return res.status(400).render('staff-management', staffFormData('لا يمكنك تعطيل حسابك الحالي.'));
  const result = transaction(() => {
    const changed = db.prepare("UPDATE users SET active=0 WHERE id=? AND role='staff'").run(id);
    if (changed.changes) {
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      auditRequest(req, 'staff.deactivated', 'user', id);
    }
    return changed;
  });
  res.redirect('/admin/staff?deactivated=1');
});

// ---------- Store settings ----------
app.get('/admin/settings', requireAdmin, (req, res) => {
  res.render('admin-settings', { title: 'إعدادات المتجر', store: res.locals.store, saved: req.query.saved === '1', error: null });
});
app.post('/admin/settings', requireAdmin, (req, res) => {
  const fields = {
    store_name: String(req.body.store_name || '').trim().slice(0, 120),
    city: String(req.body.city || '').trim().slice(0, 80),
    address: String(req.body.address || '').trim().slice(0, 300),
    phone: String(req.body.phone || '').trim().slice(0, 40),
    email: String(req.body.email || '').trim().toLowerCase().slice(0, 160),
    opening_hours: String(req.body.opening_hours || '').trim().slice(0, 120)
  };
  if (!fields.store_name || !fields.city || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email)) {
    return res.status(400).render('admin-settings', { title: 'إعدادات المتجر', store: { ...res.locals.store, ...fields }, saved: false, error: 'الاسم والمدينة وبريد إلكتروني صحيح مطلوبة.' });
  }
  transaction(() => {
    db.prepare(`UPDATE store_settings SET store_name=?,city=?,address=?,phone=?,email=?,opening_hours=?,updated_at=datetime('now') WHERE id=1`)
      .run(fields.store_name, fields.city, fields.address, fields.phone, fields.email, fields.opening_hours);
    auditRequest(req, 'store.settings_updated', 'store_settings', 1, { city: fields.city });
  });
  res.redirect('/admin/settings?saved=1');
});

// ---------- Backups ----------
app.get('/admin/backups', requireAdmin, (req,res) => {
  const files = fs.readdirSync(BACKUP_DIR).filter(f=>f.endsWith('.db')).sort().reverse()
    .map(name => ({ name, size: fs.statSync(path.join(BACKUP_DIR,name)).size }));
  res.render('backups', { title:'النسخ الاحتياطية', files, dbPath:process.env.DB_PATH || 'SQLite WAL', remoteConfigured: isBackupS3Configured(), uploaded: req.query.uploaded, uploadError: req.query.upload_error });
});
app.post('/admin/backups', requireAdmin, asyncRoute(async (req,res) => {
  const target = await backup();
  auditRequest(req, 'backup.created', 'backup', path.basename(target));
  res.redirect('/admin/backups?created=1');
}));
app.post('/admin/backups/upload', requireAdmin, asyncRoute(async (req,res) => {
  try {
    const target = await backup();
    const result = await uploadBackupToS3(target);
    auditRequest(req, 'backup.uploaded', 'backup', result.key);
    res.redirect('/admin/backups?uploaded=1');
  } catch (e) { res.redirect('/admin/backups?upload_error=' + encodeURIComponent(e.message)); }
}));
app.get('/admin/backups/:file', requireAdmin, (req,res) => {
  const file = path.basename(req.params.file);
  if (!file.endsWith('.db')) return res.status(400).send('ملف غير صالح');
  res.setHeader('X-Content-Type-Options','nosniff'); res.download(path.join(BACKUP_DIR,file));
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
  const status = err.status || 500;
  const message = err.code==='LIMIT_FILE_SIZE' ? 'حجم الصورة كبير جداً (الحد 5MB)'
    : status >= 500 ? 'حدث خطأ غير متوقع. حاول مجدداً لاحقاً.' : (err.message || 'طلب غير صالح');
  if (req.path.startsWith('/api/')) return res.status(status).json({ error: message });
  res.status(status).render('error',{title:'حدث خطأ',message});
});

function startServer() {
  // Keep the startup backup alive until shutdown has safely completed it.
  const startupBackup = Promise.resolve(dailyBackupIfNeeded()).then(async file => {
    if (file && isBackupS3Configured()) await uploadBackupToS3(file);
    return file;
  }).catch(error => {
    console.error('Backup failed:', error.message);
    return null;
  });
  if (isProduction && developmentSecret) {
    throw new Error('QR_SECRET must be configured with a unique random value before starting AZA MARKET in production.');
  }
  if (developmentSecret) console.warn('WARNING: QR_SECRET is not set. Configure it before production deployment.');

  const server = app.listen(PORT, HOST, () => {
    console.log(`AZA MARKET running at http://${HOST}:${PORT}`);
  });
  let shuttingDown = false;
  let databaseClosePromise;
  let forceCloseTimer;

  function closeDatabase() {
    if (databaseClosePromise) return databaseClosePromise;
    databaseClosePromise = startupBackup.then(() => {
      try {
        db.close();
        console.log('SQLite database closed.');
      } catch (closeError) {
        console.error('SQLite database shutdown error:', closeError);
        process.exitCode = 1;
      }
    });
    return databaseClosePromise;
  }

  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}; shutting down AZA MARKET gracefully.`);

    // Stop accepting new connections, then let in-flight requests finish.
    server.close(error => {
      if (forceCloseTimer) clearTimeout(forceCloseTimer);
      if (error) {
        console.error('HTTP server shutdown error:', error);
        process.exitCode = 1;
      }
      closeDatabase().then(() => console.log('HTTP server closed.'));
    });
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();

    // Force-close HTTP connections after the grace period, but never close
    // SQLite while the startup backup is still using the database.
    forceCloseTimer = setTimeout(() => {
      console.error('Graceful shutdown timed out; closing remaining HTTP connections.');
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      closeDatabase();
    }, 10000);
    forceCloseTimer.unref();
  }

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  return server;
}

// Importing the Express app in tests must not start a listener or install
// process-level signal handlers. The executable entry point owns the lifecycle.
if (require.main === module) startServer();

module.exports = app;
