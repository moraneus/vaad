// Secret URL prefix (env.URL_PREFIX) — pure routing decisions.
//
// Import-free on purpose so `node --test` can load it. functions/_middleware.js
// is the only caller that touches Request/Response.
//
// Contract:
//  * URL_PREFIX unset/blank/malformed  -> everything is served at the root,
//    byte-identical to a build without this feature (deliberate fail-open: a
//    cleared or mistyped secret must never make the system unreachable).
//  * URL_PREFIX set -> the app shell is served at /<prefix>/…; every other
//    root path is a plain 404, except the routes in ROOT_EXEMPT (registered
//    with Google or called by an external scheduler) and /api/* requests that
//    carry the gate cookie the shell page handed out.
//
// This is camouflage against scanners, not an access control: the prefix
// travels in history, shared links and Referer headers.

// Routes that must keep answering at the root even when a prefix is set.
export const ROOT_EXEMPT = [
  '/api/auth/identity-callback',       // Google OAuth redirect URI (registered)
  '/api/drive/auth-callback',          // Google OAuth redirect URI (registered)
  '/api/admin/auto-extend-monthly-cron', // external scheduler, x-cron-secret
  '/api/admin/monthly-report-cron',      // external scheduler, x-cron-secret
];

export const GATE_COOKIE = 'vaad_gate';

const SAFE = /^[A-Za-z0-9._~-]+$/;

// Returns the clean prefix, or '' when it is unset or unusable. Unusable
// values fail open (serve at root) for the same reason an unset one does.
export function normalizePrefix(raw) {
  if (typeof raw !== 'string') return '';
  const p = raw.trim().replace(/^\/+|\/+$/g, '');
  if (!p || !SAFE.test(p)) return '';
  if (p === '.' || p === '..' || p === 'api') return '';
  return p;
}

// Where the app lives: '/' or '/<prefix>/'. Used for server-built redirects.
export function appBase(raw) {
  const p = normalizePrefix(raw);
  return p ? `/${p}/` : '/';
}

function stripTrailingSlashes(path) {
  const s = path.replace(/\/+$/, '');
  return s || '/';
}

export function isRootExempt(pathname) {
  return ROOT_EXEMPT.includes(stripTrailingSlashes(pathname));
}

// action:
//   pass      prefix unset; serve `path` unchanged
//   serve     prefixed static request; serve asset at `path`
//   dispatch  prefixed request for a root-exempt function; run it
//   exempt    root-exempt function requested at the root; run it unchanged
//   api       root /api/* request carrying the gate cookie; run unchanged
//   redirect  /<prefix> without trailing slash -> `location`
//   notfound  plain 404
export function resolveRoute(pathname, rawPrefix, gated) {
  const prefix = normalizePrefix(rawPrefix);
  if (!prefix) return { action: 'pass', path: pathname };

  const head = `/${prefix}`;
  if (pathname === head) return { action: 'redirect', location: `${head}/` };
  if (pathname.startsWith(`${head}/`)) {
    const rest = pathname.slice(head.length).replace(/^\/+/, '/');
    if (isRootExempt(rest)) return { action: 'dispatch', path: stripTrailingSlashes(rest) };
    // Pages routes functions by the original URL, so a rewritten /api path
    // cannot reach its handler. Clients call /api at the root (gate cookie).
    if (rest === '/api' || rest.startsWith('/api/')) return { action: 'notfound' };
    return { action: 'serve', path: rest };
  }

  if (isRootExempt(pathname)) return { action: 'exempt', path: pathname };
  if (gated && pathname.startsWith('/api/')) return { action: 'api', path: pathname };
  return { action: 'notfound' };
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// The gate cookie proves "this browser loaded the prefixed shell". It carries
// HMAC-SHA256(SESSION_SECRET, label + prefix), never the prefix itself, so a
// captured cookie (proxy log, crash report, screenshot) reveals nothing about
// the URL. Binding the prefix into the MAC means rotating the prefix
// invalidates old cookies. Returns '' when it cannot be computed.
export async function gateToken(rawPrefix, sessionSecret) {
  const prefix = normalizePrefix(rawPrefix);
  if (!prefix || typeof sessionSecret !== 'string' || !sessionSecret) return '';
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(sessionSecret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`vaad-url-gate-v1:${prefix}`)));
  let hex = '';
  for (const b of sig) hex += b.toString(16).padStart(2, '0');
  return hex;
}

export async function hasGateCookie(cookieHeader, rawPrefix, sessionSecret) {
  if (typeof cookieHeader !== 'string') return false;
  const expected = await gateToken(rawPrefix, sessionSecret);
  if (!expected) return false;
  for (const part of cookieHeader.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== GATE_COOKIE) continue;
    return safeEqual(part.slice(i + 1).trim(), expected);
  }
  return false;
}

// Long-lived (one year) and re-issued on every prefixed shell load, so it
// does not lapse under a user who keeps the app open.
export const GATE_MAX_AGE = 31536000;
export function gateCookie(token, secure) {
  return `${GATE_COOKIE}=${token}; Path=/; Max-Age=${GATE_MAX_AGE}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

// The asset layer can answer a prefixed request with a root-relative 3xx
// (e.g. /<prefix>/index.html -> /). Put the prefix back on it.
export function prefixRedirectLocation(location, rawPrefix) {
  const prefix = normalizePrefix(rawPrefix);
  if (!prefix || typeof location !== 'string') return location;
  if (!location.startsWith('/') || location.startsWith('//')) return location;
  return `/${prefix}${location}`;
}

// Server-rendered result pages (OAuth callbacks) live at the root, where
// anyone can request them, and link back into the app. The link sits between
// NAV markers and carries APP_BASE_TOKEN. Only a caller that has proven it
// belongs to a flow (validated state) or holds the gate cookie may be shown the
// real prefix; everyone else gets the page with the whole block removed.
export const APP_BASE_TOKEN = '__APP_BASE__';
export const NAV_START = '<!--APPNAV-->';
export const NAV_END = '<!--/APPNAV-->';

export function applyBase(text, rawPrefix, authorized) {
  if (!normalizePrefix(rawPrefix) || authorized) {
    return text.split(NAV_START).join('').split(NAV_END).join('').split(APP_BASE_TOKEN).join(appBase(rawPrefix));
  }
  return text.replace(/<!--APPNAV-->[\s\S]*?<!--\/APPNAV-->/g, '').split(APP_BASE_TOKEN).join('');
}

export async function rebaseHtml(res, rawPrefix, authorized) {
  if (!(res.headers.get('content-type') || '').includes('text/html')) return res;
  return new Response(applyBase(await res.text(), rawPrefix, authorized), res);
}
