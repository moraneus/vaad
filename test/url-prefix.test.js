// Secret URL prefix: pure routing decisions used by functions/_middleware.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePrefix, appBase, isRootExempt, resolveRoute,
  hasGateCookie, gateCookie, gateToken, prefixRedirectLocation,
} from '../functions/lib/url-prefix.js';

const P = 'k3x9Qa-7Lm_2';
const EXEMPT = [
  '/api/auth/identity-callback',
  '/api/admin/auto-extend-monthly-cron',
  '/api/admin/monthly-report-cron',
  '/api/drive/auth-callback',
];

test('unset prefix leaves every path untouched (fail-open)', () => {
  for (const raw of [undefined, null, '', '   ', '/', '//']) {
    for (const p of ['/', '/api/auth/me', '/assets/js/app.js', '/whatever', '/x/y/']) {
      assert.deepEqual(resolveRoute(p, raw, false), { action: 'pass', path: p });
    }
    assert.equal(appBase(raw), '/');
  }
});

test('malformed prefixes fail open instead of locking the building out', () => {
  for (const raw of ['a/b', 'has space', 'ü', 'api', 'a?b', 'a#b', 'a%2Fb']) {
    assert.equal(normalizePrefix(raw), '', raw);
    assert.equal(resolveRoute('/api/x', raw, false).action, 'pass');
  }
});

test('surrounding whitespace and slashes on the secret are tolerated', () => {
  assert.equal(normalizePrefix(`  /${P}/ `), P);
  assert.equal(appBase(`/${P}/`), `/${P}/`);
});

test('a set prefix is stripped from the path', () => {
  assert.deepEqual(resolveRoute(`/${P}/`, P, false), { action: 'serve', path: '/' });
  assert.deepEqual(resolveRoute(`/${P}/assets/js/app.js`, P, false), { action: 'serve', path: '/assets/js/app.js' });
  assert.deepEqual(resolveRoute(`/${P}/assets/css/styles.css`, P, false), { action: 'serve', path: '/assets/css/styles.css' });
});

test('bare prefix without trailing slash redirects to the slash form', () => {
  assert.deepEqual(resolveRoute(`/${P}`, P, false), { action: 'redirect', location: `/${P}/` });
});

test('prefix match is exact on the first segment, not startsWith', () => {
  assert.equal(resolveRoute('/abcdef/', 'abc', false).action, 'notfound');
  assert.equal(resolveRoute('/abcdef', 'abc', false).action, 'notfound');
  assert.equal(resolveRoute('/abc-x/assets/js/app.js', 'abc', false).action, 'notfound');
  assert.equal(resolveRoute('/abc/', 'abc', false).action, 'serve');
  // prefix appearing later in the path is not a match
  assert.equal(resolveRoute(`/assets/${P}/x`, P, false).action, 'notfound');
  // case sensitive
  assert.equal(resolveRoute('/ABC/', 'abc', false).action, 'notfound');
});

test('non-matching paths 404, including the bare root', () => {
  for (const p of ['/', '/index.html', '/assets/js/app.js', '/favicon.ico', '/robots.txt', '/api/auth/me', '/api/apartments-public']) {
    assert.deepEqual(resolveRoute(p, P, false), { action: 'notfound' }, p);
  }
});

test('root /api passes only with the gate cookie', () => {
  assert.deepEqual(resolveRoute('/api/auth/me', P, true), { action: 'api', path: '/api/auth/me' });
  assert.equal(resolveRoute('/', P, true).action, 'notfound');
  assert.equal(resolveRoute('/assets/js/app.js', P, true).action, 'notfound');
  assert.equal(resolveRoute('/apix', P, true).action, 'notfound');
});

test('root-exempt routes work at the root with and without the prefix set', () => {
  for (const r of EXEMPT) {
    assert.equal(isRootExempt(r), true, r);
    assert.deepEqual(resolveRoute(r, undefined, false), { action: 'pass', path: r });
    assert.deepEqual(resolveRoute(r, P, false), { action: 'exempt', path: r }, r);
    assert.deepEqual(resolveRoute(r + '/', P, false), { action: 'exempt', path: r + '/' }, r);
  }
});

test('root-exempt routes also work under the prefix', () => {
  for (const r of EXEMPT) {
    assert.deepEqual(resolveRoute(`/${P}${r}`, P, false), { action: 'dispatch', path: r }, r);
    assert.deepEqual(resolveRoute(`/${P}${r}/`, P, false), { action: 'dispatch', path: r }, r);
  }
});

test('other prefixed /api paths cannot be dispatched and 404', () => {
  assert.equal(resolveRoute(`/${P}/api/auth/me`, P, false).action, 'notfound');
  assert.equal(resolveRoute(`/${P}/api/auth/identity-callback-x`, P, false).action, 'notfound');
});

test('exempt matching is exact, not prefix-based', () => {
  assert.equal(isRootExempt('/api/auth/identity-callback-evil'), false);
  assert.equal(isRootExempt('/api/auth/identity-callbackx'), false);
  assert.equal(isRootExempt('/api/auth/me'), false);
  assert.equal(resolveRoute('/api/auth/identity-callback/extra', P, false).action, 'notfound');
});

test('gate cookie is an HMAC: never contains the prefix, bound to secret and prefix', async () => {
  const tok = await gateToken(P, 'sess-secret');
  assert.match(tok, /^[0-9a-f]{64}$/);
  assert.ok(!tok.includes(P));
  const c = gateCookie(tok, true);
  assert.ok(!c.includes(P));
  assert.match(c, /HttpOnly/);
  assert.match(c, /Secure/);
  assert.match(c, /SameSite=Lax/);
  assert.match(c, /Max-Age=31536000/);
  assert.match(c, /Path=\/(;|$)/);
  assert.doesNotMatch(gateCookie(tok, false), /Secure/);
  assert.notEqual(tok, await gateToken(P, 'other-secret'));
  assert.notEqual(tok, await gateToken(P + 'x', 'sess-secret'));
  assert.equal(await gateToken(undefined, 'sess-secret'), '');
  assert.equal(await gateToken(P, ''), '');
  assert.equal(await gateToken(P, undefined), '');
});

test('gate cookie verification: exact match only', async () => {
  const tok = await gateToken(P, 'S');
  assert.equal(await hasGateCookie(`a=1; vaad_gate=${tok}; b=2`, P, 'S'), true);
  assert.equal(await hasGateCookie(`vaad_gate=${tok}x`, P, 'S'), false);
  assert.equal(await hasGateCookie(`vaad_gate=${tok.slice(0, -1)}`, P, 'S'), false);
  assert.equal(await hasGateCookie(`vaad_gate=${P}`, P, 'S'), false, 'raw prefix is not accepted');
  assert.equal(await hasGateCookie(`vaad_gate=${tok}`, P, 'wrong'), false);
  assert.equal(await hasGateCookie(`vaad_gate=${tok}`, 'other', 'S'), false, 'rotated prefix invalidates');
  assert.equal(await hasGateCookie('vaad_gate=', P, 'S'), false);
  assert.equal(await hasGateCookie(null, P, 'S'), false);
  assert.equal(await hasGateCookie(`vaad_gate=${tok}`, undefined, 'S'), false);
});

test('redirect locations from the asset layer regain the prefix', () => {
  assert.equal(prefixRedirectLocation('/', P), `/${P}/`);
  assert.equal(prefixRedirectLocation('/assets/x?y=1', P), `/${P}/assets/x?y=1`);
  assert.equal(prefixRedirectLocation('/', undefined), '/');
  assert.equal(prefixRedirectLocation('https://example.com/', P), 'https://example.com/');
});

import { applyBase, rebaseHtml, APP_BASE_TOKEN } from '../functions/lib/url-prefix.js';

test('result pages link back into the app: root when unset, prefixed when set', async () => {
  const page = `a<!--APPNAV--><a href="${APP_BASE_TOKEN}#settings">x</a><!--/APPNAV-->b`;
  assert.equal(applyBase(page, undefined), 'a<a href="/#settings">x</a>b');
  assert.equal(applyBase(page, P, true), `a<a href="/${P}/#settings">x</a>b`);
  assert.equal(applyBase(page, P, false), 'ab', 'unauthorised caller: block removed, prefix absent');
  const res = new Response(page, { status: 400, headers: { 'content-type': 'text/html; charset=utf-8' } });
  const out = await rebaseHtml(res, P, true);
  assert.equal(out.status, 400);
  assert.equal(await out.text(), `a<a href="/${P}/#settings">x</a>b`);
  const json = new Response('{"a":1}', { headers: { 'content-type': 'application/json' } });
  assert.equal(await (await rebaseHtml(json, P, true)).text(), '{"a":1}');
});
