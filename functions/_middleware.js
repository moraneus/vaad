// Global middleware: security headers, prune expired sessions occasionally.

import { pruneExpiredSessions } from './lib/session.js';
import { MissingSecretError, missingSecretResponse } from './lib/secret.js';
import {
  resolveRoute, normalizePrefix, hasGateCookie, gateToken, gateCookie, prefixRedirectLocation,
} from './lib/url-prefix.js';
import { onRequestGet as identityCallbackGet } from './api/auth/identity-callback.js';
import { onRequestGet as driveCallbackGet } from './api/drive/auth-callback.js';
import { onRequestPost as autoExtendCronPost } from './api/admin/auto-extend-monthly-cron.js';
import { onRequestPost as monthlyReportCronPost } from './api/admin/monthly-report-cron.js';

// Pages routes functions by the original URL, so a prefixed request for a
// function cannot be rewritten onto its handler. The routes that must answer
// under the prefix as well as at the root are dispatched explicitly.
const DISPATCH = {
  '/api/auth/identity-callback': { GET: identityCallbackGet },
  '/api/drive/auth-callback': { GET: driveCallbackGet },
  '/api/admin/auto-extend-monthly-cron': { POST: autoExtendCronPost },
  '/api/admin/monthly-report-cron': { POST: monthlyReportCronPost },
};

// Empty-bodied 404; never names the app or the prefix.
const notFound = () => new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });

export const onRequest = async (context) => {
  const { request, next, env } = context;
  const reqUrl = new URL(request.url);

  // Prefix configured but SESSION_SECRET missing: the gate cannot be verified
  // and the app must not be served. A bare 404 (not the operator-facing 500)
  // so the broken state does not reveal that an application exists here.
  if (normalizePrefix(env.URL_PREFIX) && !env.SESSION_SECRET) {
    return withSecurityHeaders(notFound(), reqUrl);
  }

  // Secret URL prefix. Unset -> action 'pass', i.e. exactly the old behaviour.
  // Decided before the SESSION_SECRET check so a scanner learns nothing.
  const route = resolveRoute(reqUrl.pathname, env.URL_PREFIX,
    await hasGateCookie(request.headers.get('cookie'), env.URL_PREFIX, env.SESSION_SECRET));
  if (route.action === 'notfound') return withSecurityHeaders(notFound(), reqUrl);
  if (route.action === 'redirect') {
    return withSecurityHeaders(new Response(null, {
      status: 308, headers: { location: route.location + reqUrl.search },
    }), reqUrl);
  }

  // Fail closed: without SESSION_SECRET nothing may be signed, verified or
  // decrypted, so refuse every API request up front with an operator-facing 500.
  if (!env.SESSION_SECRET && route.path.startsWith('/api/')) {
    return missingSecretResponse();
  }

  // Best-effort cleanup (1% of requests)
  if (Math.random() < 0.01 && env.DB) {
    pruneExpiredSessions(env.DB).catch(() => {});
  }

  let response;
  try {
    if (route.action === 'dispatch') {
      const handler = DISPATCH[route.path]?.[request.method];
      response = handler ? await handler(context) : notFound();
    } else if (route.action === 'serve') {
      const target = new URL(reqUrl);
      target.pathname = route.path;
      response = await next(new Request(target, request));
      const loc = response.headers.get('location');
      if (loc && response.status >= 300 && response.status < 400) {
        response = new Response(response.body, response);
        response.headers.set('location', prefixRedirectLocation(loc, env.URL_PREFIX));
      }
      // Hand the browser the key to /api when it loads the shell.
      // A conditional request answered 304 carries no content-type, so key off
      // the path as well, or a cached shell would never re-issue the cookie.
      const isShell = route.path === '/' || route.path.endsWith('.html')
        || (response.headers.get('content-type') || '').includes('text/html');
      if (isShell && response.status < 400) {
        const token = await gateToken(env.URL_PREFIX, env.SESSION_SECRET);
        if (token) {
          response = new Response(response.body, response);
          response.headers.append('set-cookie', gateCookie(token, reqUrl.protocol === 'https:'));
        }
      }
    } else {
      response = await next();
    }
  } catch (err) {
    if (err instanceof MissingSecretError) return missingSecretResponse();
    return new Response(JSON.stringify({ error: 'שגיאת שרת', detail: String(err?.message || err) }), {
      status: 500,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }

  return withSecurityHeaders(response, reqUrl);
};

// Apply security headers to all responses
function withSecurityHeaders(response, url) {
  const h = new Headers(response.headers);
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('X-Frame-Options', 'DENY');
  h.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  h.set('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  // CSP: tight; only self for scripts/styles. Allow inline styles (we use them) and inline event scripts disallowed.
  if (!h.has('Content-Security-Policy')) {
    h.set('Content-Security-Policy', [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data: blob:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '));
  }
  // HSTS only on HTTPS (Cloudflare always provides it on production)
  if (url.protocol === 'https:') h.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');

  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h });
}
