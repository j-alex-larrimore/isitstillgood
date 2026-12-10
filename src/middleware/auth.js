// src/middleware/auth.js  — JWT guard for protected routes
const jwt  = require('jsonwebtoken');
const prisma = require('../lib/prisma');

/**
 * requireAuth — verifies the JWT from Authorization header or httpOnly cookie.
 * Sets req.user on success.
 */
async function requireAuth(req, res, next) {
  try {
    let token = null;

    // 1. Bearer token in Authorization header (API / mobile clients)
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
      token = authHeader.slice(7);
    }

    // 2. httpOnly cookie (browser clients — more secure)
    if (!token && req.cookies?.access_token) {
      token = req.cookies.access_token;
    }

    if (!token) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const payload = jwt.verify(token, process.env.JWT_SECRET);

    // Only an ACCESS token authenticates a request. Without this check any
    // JWT signed with JWT_SECRET whose sub names a real user would open a
    // session — including the long-lived, single-purpose tokens that travel
    // in email links, where they end up in browser history, Referer headers
    // and proxy logs. signAccessToken has always set type:'access', so this
    // rejects nothing that was ever valid.
    if (payload.type !== 'access') {
      return res.status(401).json({ error: 'Invalid token' });
    }

    // Attach lean user object — re-fetch only what we need
    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true, email: true, username: true,
        displayName: true, avatarUrl: true, profilePublic: true,
        defaultVisibility: true, isAdmin: true, canceledAt: true,
      },
    });

    if (!user) return res.status(401).json({ error: 'User not found' });
    // A still-valid access token issued before cancellation shouldn't keep working
    if (user.canceledAt) return res.status(401).json({ error: 'Account canceled', code: 'ACCOUNT_CANCELED' });

    req.user = user;
    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Token expired', code: 'TOKEN_EXPIRED' });
    }
    return res.status(401).json({ error: 'Invalid token' });
  }
}

/**
 * optionalAuth — like requireAuth but won't 401 if no token.
 * Useful for public endpoints that behave differently for logged-in users.
 */
async function optionalAuth(req, res, next) {
  try {
    let token = null;
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) token = authHeader.slice(7);
    if (!token && req.cookies?.access_token) token = req.cookies.access_token;
    if (!token) return next();

    const payload = jwt.verify(token, process.env.JWT_SECRET);
    // Same gate as requireAuth — a non-access token means logged-out here,
    // not an error, since this route works either way.
    if (payload.type !== 'access') { req.user = null; return next(); }
    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, username: true, displayName: true, avatarUrl: true, canceledAt: true },
    });
    // Treat a canceled account as logged-out on optional-auth (public) routes
    req.user = (user && !user.canceledAt) ? user : null;
  } catch {
    req.user = null;
  }
  next();
}

module.exports = { requireAuth, optionalAuth };
