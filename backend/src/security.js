'use strict';

// Hardening for the standalone server (server.example.js). Dependency-free on purpose.

/** Security headers for the API and the dashboard page. */
function securityHeaders(req, res, next) {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    // the dashboard loads only its own files; charts use inline styles
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
      "connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  });
  next();
}

/**
 * Fixed-window rate limit per client IP, in memory (one server process).
 * limit requests per windowMs; answers 429 with Retry-After.
 */
function rateLimit({ limit, windowMs = 60_000, name = 'api' }) {
  const hits = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
  }, windowMs);
  if (timer.unref) timer.unref();
  return (req, res, next) => {
    const now = Date.now();
    const key = req.socket.remoteAddress || 'unknown';
    let h = hits.get(key);
    if (!h || h.reset <= now) {
      h = { count: 0, reset: now + windowMs };
      hits.set(key, h);
    }
    h.count += 1;
    if (h.count > limit) {
      res.set('Retry-After', String(Math.ceil((h.reset - now) / 1000)));
      return res.status(429).json({ error: `Quá nhiều yêu cầu (${name}), thử lại sau ít phút` });
    }
    return next();
  };
}

/** True when the request went through a reverse proxy (so "localhost" no longer means "this machine"). */
function viaProxy(req) {
  return Boolean(req.get('x-forwarded-for') || req.get('forwarded') || req.get('x-real-ip'));
}

module.exports = { securityHeaders, rateLimit, viaProxy };
