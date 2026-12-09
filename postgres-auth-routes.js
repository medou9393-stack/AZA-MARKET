'use strict';

const COOKIE_NAME = 'aza_session';
const SESSION_DAYS = 30;

function safeNext(value, fallback = '/account') {
  const target = String(value || fallback);
  return target.startsWith('/') && !target.startsWith('//') && !target.includes('\\')
    ? target : fallback;
}

function createPostgresAuthRouter({
  express,
  authService,
  isProduction = false,
  authRateLimit = (_req, _res, next) => next()
} = {}) {
  if (!express || typeof express.Router !== 'function') throw new TypeError('Express is required');
  const required = ['login', 'register', 'logout', 'updateProfile', 'changePassword'];
  if (!authService || required.some(name => typeof authService[name] !== 'function')) {
    throw new TypeError('A compatible PostgreSQL auth service is required');
  }

  const router = express.Router();
  const asyncRoute = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
  const setSessionCookie = (req, res, session) => {
    res.cookie(COOKIE_NAME, session.token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: Boolean(isProduction || req.secure),
      maxAge: SESSION_DAYS * 86400000,
      path: '/'
    });
    req.session = {
      token: session.token,
      rawToken: session.token,
      csrf_token: session.csrfToken,
      expires_at: session.expiresAt,
      user_id: session.user?.id || null
    };
    req.user = session.user || null;
    res.locals = res.locals || {};
    res.locals.user = req.user;
    res.locals.csrfToken = session.csrfToken;
  };
  const clearSessionCookie = res => res.clearCookie(COOKIE_NAME, { path: '/' });
  const validMoroccanPhone = phone => /^(\+212|0)[5-7]\d{8}$/.test(phone);

  router.get('/login', (req, res) => res.render('login', {
    title: 'تسجيل الدخول', error: null, next: safeNext(req.query?.next)
  }));

  router.get('/register', (_req, res) => res.render('register', {
    title: 'إنشاء حساب', error: null
  }));

  router.post('/login', authRateLimit, asyncRoute(async (req, res) => {
    const result = await authService.login({
      email: String(req.body?.email || '').trim().toLowerCase(),
      password: typeof req.body?.password === 'string' ? req.body.password : ''
    });
    if (!result.ok) return res.status(401).render('login', {
      title: 'تسجيل الدخول',
      error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة.',
      next: safeNext(req.body?.next)
    });
    if (req.session?.rawToken) await authService.logout(req.session.rawToken);
    setSessionCookie(req, res, { ...result.session, user: result.user });
    return res.redirect(safeNext(req.body?.next));
  }));

  router.post('/register', authRateLimit, asyncRoute(async (req, res) => {
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const phone = String(req.body?.phone || '').replace(/[\s-]/g, '');
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const address = String(req.body?.address || '').trim();
    let error = null;
    if (name.length < 2 || name.length > 120) error = 'الاسم الكامل مطلوب.';
    else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) error = 'البريد الإلكتروني غير صحيح.';
    else if (!validMoroccanPhone(phone)) error = 'رقم الهاتف المغربي غير صحيح.';
    else if (password.length < 12 || password.length > 256) error = 'كلمة المرور يجب أن تحتوي على 12 حرفاً على الأقل.';
    if (error) return res.status(400).render('register', { title: 'إنشاء حساب', error });
    const result = await authService.register({ name, email, phone, address, password });
    if (!result.ok) {
      const message = result.reason === 'email_exists' ? 'هذا البريد الإلكتروني مسجل بالفعل.' : 'معلومات التسجيل غير صحيحة.';
      return res.status(result.reason === 'email_exists' ? 409 : 400).render('register', { title: 'إنشاء حساب', error: message });
    }
    if (req.session?.rawToken) await authService.logout(req.session.rawToken);
    setSessionCookie(req, res, { ...result.session, user: result.user });
    return res.redirect('/account');
  }));

  router.post('/logout', asyncRoute(async (req, res) => {
    if (req.session?.rawToken) await authService.logout(req.session.rawToken);
    clearSessionCookie(res);
    return res.redirect('/');
  }));

  router.post('/account/profile', asyncRoute(async (req, res) => {
    if (!req.user) return res.redirect('/login?next=%2Faccount');
    const name = String(req.body?.name || '').trim();
    const phone = String(req.body?.phone || '').replace(/[\s-]/g, '');
    const address = String(req.body?.address || '').trim();
    if (name.length < 2 || name.length > 120 || !validMoroccanPhone(phone) || address.length > 1000) {
      return res.redirect('/account?error=invalid');
    }
    const user = await authService.updateProfile(req.user.id, { name, phone, address });
    if (!user) return res.redirect('/login');
    req.user = user;
    res.locals.user = user;
    return res.redirect('/account?updated=1');
  }));

  router.post('/account/password', asyncRoute(async (req, res) => {
    if (!req.user) return res.redirect('/login?next=%2Faccount');
    const currentPassword = typeof req.body?.current_password === 'string' ? req.body.current_password : '';
    const newPassword = typeof req.body?.new_password === 'string' ? req.body.new_password : '';
    if (newPassword.length < 12 || newPassword.length > 256) return res.redirect('/account?error=weak_password');
    const changed = await authService.changePassword(req.user.id, currentPassword, newPassword);
    if (!changed) return res.redirect('/account?error=current_password');
    clearSessionCookie(res);
    return res.redirect('/login?password_updated=1');
  }));

  return router;
}

module.exports = { createPostgresAuthRouter, safeNext };
