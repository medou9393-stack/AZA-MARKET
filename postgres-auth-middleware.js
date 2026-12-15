'use strict';

const COOKIE_NAME = 'aza_session';

function readCookie(header, name = COOKIE_NAME) {
  if (typeof header !== 'string' || !header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0 || part.slice(0, index).trim() !== name) continue;
    const raw = part.slice(index + 1).trim();
    try { return decodeURIComponent(raw); } catch (_) { return null; }
  }
  return null;
}

function createPostgresSessionMiddleware({ authService, isProduction = false, sessionDays = 30 } = {}) {
  if (!authService || typeof authService.resolveSession !== 'function' ||
      typeof authService.createGuestSession !== 'function') {
    throw new TypeError('A compatible PostgreSQL auth service is required');
  }
  if (!Number.isFinite(sessionDays) || sessionDays < 1 || sessionDays > 365) {
    throw new TypeError('Session duration must be between 1 and 365 days');
  }

  return async function postgresSessionMiddleware(req, res, next) {
    try {
      const suppliedToken = readCookie(req.headers?.cookie);
      let session = suppliedToken ? await authService.resolveSession(suppliedToken) : null;
      let token = suppliedToken;
      if (!session) {
        const guest = await authService.createGuestSession();
        token = guest.token;
        session = { csrfToken: guest.csrfToken, expiresAt: guest.expiresAt, user: null };
        res.cookie(COOKIE_NAME, token, {
          httpOnly: true,
          sameSite: 'lax',
          secure: Boolean(isProduction || req.secure),
          maxAge: sessionDays * 86400000,
          path: '/'
        });
      }

      const user = session.user || null;
      req.session = {
        token,
        rawToken: token,
        csrf_token: session.csrfToken,
        expires_at: session.expiresAt,
        user_id: user ? user.id : null
      };
      req.user = user;
      res.locals = res.locals || {};
      res.locals.user = user;
      res.locals.csrfToken = session.csrfToken;
      next();
    } catch (error) {
      next(error);
    }
  };
}

module.exports = { createPostgresSessionMiddleware, readCookie, COOKIE_NAME };
