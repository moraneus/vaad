// The OAuth callbacks are root-exempt (Google must reach them), so they are
// reachable by anyone. They must never reveal URL_PREFIX to a caller that has
// not proven it belongs to a flow (validated state) or holds the gate cookie.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onRequestGet as identityGet } from '../functions/api/auth/identity-callback.js';
import { onRequestGet as driveGet } from '../functions/api/drive/auth-callback.js';
import { onRequest as middleware } from '../functions/_middleware.js';
import { gateToken } from '../functions/lib/url-prefix.js';
import { createSession } from '../functions/lib/session.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const P = 'Zk3x9Q-pfx-secret';
const SECRET = 'test-session-secret';

function realDB() {
  const sqlite = new DatabaseSync(':memory:');
  let pending = readFileSync(join(ROOT, 'schema.sql'), 'utf8')
    .replace(/^\s*--.*$/gm, '').split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean);
  for (let pass = 0; pass < 6 && pending.length; pass++) {
    pending = pending.filter((stmt) => { try { sqlite.exec(stmt); return false; } catch { return true; } });
  }
  return {
    sqlite,
    async batch(stmts) { const out = []; for (const x of stmts) out.push(await x.run()); return out; },
    prepare(sql) {
      let params = [];
      return {
        bind(...p) { params = p; return this; },
        async run() { const r = sqlite.prepare(sql).run(...params); return { success: true, meta: { changes: r.changes } }; },
        async first() { return sqlite.prepare(sql).get(...params) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...params) }; },
      };
    },
  };
}

const envWith = (db, extra = {}) => ({ DB: db, SESSION_SECRET: SECRET, PBKDF2_ITERATIONS: '1000', URL_PREFIX: P, ...extra });
const dump = async (res) => [...res.headers].map(([k, v]) => `${k}: ${v}`).join('\n') + '\n' + await res.text();
const call = (handler, url, env, headers = {}) => handler({ request: new Request(url, { headers }), env, next: async () => new Response('next') });

const CB = [
  ['identity', identityGet, 'https://x.test/api/auth/identity-callback'],
  ['drive', driveGet, 'https://x.test/api/drive/auth-callback'],
];

for (const [name, h, base] of CB) {
  for (const q of ['', '?error=access_denied', '?code=a&state=nope', '?code=a']) {
    test(`${name} callback ${q || '(no params)'} without a flow leaks no prefix`, async () => {
      const res = await call(h, base + q, envWith(realDB()));
      const text = await dump(res);
      assert.ok(!text.includes(P), 'prefix absent from headers and body');
      assert.ok(!text.includes('__APP_BASE__'), 'no raw token');
      assert.ok(!/href="[^"]*#settings/.test(text) && !/location\.href/.test(text), 'no app link or redirect script');
    });
  }
  test(`${name} callback through the middleware leaks no prefix (end to end)`, async () => {
    const env = envWith(realDB());
    for (const url of [base, `https://x.test/${P}${new URL(base).pathname}`]) {
      const request = new Request(url);
      const res = await middleware({ request, env, next: async () => h({ request, env }) });
      assert.ok(!(await dump(res)).includes(P) || url.includes(`/${P}/`) === false, url);
    }
    // the root form is the one an attacker can reach; it must be clean
    const request = new Request(base);
    const res = await middleware({ request, env, next: async () => h({ request, env }) });
    assert.ok(!(await dump(res)).includes(P));
  });
  test(`${name} callback with the prefix unset is byte-for-byte the old page (link to /#settings)`, async () => {
    const res = await call(h, base + '?error=x', envWith(realDB(), { URL_PREFIX: undefined }));
    const text = await res.text();
    assert.ok(text.includes('href="/#settings"'));
    assert.ok(text.includes("location.href = '/#settings'"));
    assert.ok(!text.includes('APPNAV') && !text.includes('__APP_BASE__'));
  });
  test(`${name} callback for a caller holding the gate cookie links into the app`, async () => {
    const tok = await gateToken(P, SECRET);
    const res = await call(h, base + '?error=x', envWith(realDB()), { cookie: `vaad_gate=${tok}` });
    assert.ok((await res.text()).includes(`href="/${P}/#settings"`));
  });
}

test('prefix set + SESSION_SECRET missing: everything is a bare 404 (no 500 hint, no app)', async () => {
  for (const url of ['https://x.test/', `https://x.test/${P}/`, 'https://x.test/api/auth/me',
    'https://x.test/api/auth/identity-callback', `https://x.test/${P}/api/auth/identity-callback`]) {
    const res = await middleware({ request: new Request(url), env: { DB: realDB(), URL_PREFIX: P }, next: async () => new Response('app', { status: 200 }) });
    assert.equal(res.status, 404, url);
    const text = await dump(res);
    assert.ok(!text.includes(P) && !text.includes('app'), url);
  }
});

test('legitimate identity flow still returns into the app: result page link', async () => {
  const db = realDB();
  const env = envWith(db);
  const minted = await createSession(db, { role: 'admin', apartmentId: null, userLabel: 'מנהל', ownerId: null }, env, new Request('https://x.test/'));
  db.sqlite.exec("INSERT INTO identity_oauth_state (state, purpose, scope, nonce) VALUES ('st1', 'register', 'master', 'n1')");
  // exchange is the network call: stub fetch so the real exchange path fails fast
  // after the state is validated (page must then link back into the app).
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };
  try {
    const res = await call(identityGet, 'https://x.test/api/auth/identity-callback?code=c&state=st1', env,
      { cookie: `vaad_session=${minted.token}; vaad_oauth_nonce_st1=n1` });
    const text = await res.text();
    assert.ok(text.includes(`href="/${P}/#settings"`), 'validated flow links to the prefixed app');
    assert.ok(text.includes(`location.href = '/${P}/#settings'`));
  } finally { globalThis.fetch = realFetch; }
});

test('legitimate identity flow: 302 locations carry the prefix (reset branch)', async () => {
  // Drive handleCallback's redirect branch with an injected exchange.
  const { handleCallback } = await import('../functions/api/auth/identity-callback.js');
  const db = realDB();
  const env = envWith(db);
  db.sqlite.exec("INSERT INTO admin_recovery (id, email, verified_at, updated_at) VALUES (1, 'v@example.com', datetime('now'), datetime('now'))");
  db.sqlite.exec("INSERT INTO identity_oauth_state (state, purpose, scope, nonce) VALUES ('st2', 'reset', 'master', 'n2')");
  const request = new Request('https://x.test/api/auth/identity-callback?code=c&state=st2', { headers: { cookie: 'vaad_oauth_nonce_st2=n2' } });
  const res = await handleCallback({ request, env }, { passed: false }, async () => 'v@example.com');
  assert.equal(res.status, 302);
  assert.ok(res.headers.get('location').startsWith(`/${P}/?reset=`), res.headers.get('location'));
});

test('legitimate drive flow: validated state links back into the app', async () => {
  const db = realDB();
  db.sqlite.exec("INSERT INTO oauth_state (state, user_label) VALUES ('ds1', 'admin')");
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };
  try {
    const res = await call(driveGet, 'https://x.test/api/drive/auth-callback?code=c&state=ds1', envWith(db));
    assert.ok((await res.text()).includes(`href="/${P}/#settings"`));
  } finally { globalThis.fetch = realFetch; }
});

// The OAuth ?error= parameter is attacker-controlled: Google is not the only
// party that can send the browser to this URL. Every other message in the
// handler escapes; this one did not, so markup in the parameter reached the
// page. CSP blocks inline script, but injected markup (a link, an image, a
// form) still renders, which is enough for phishing on a page the user was
// told to trust.
test('callback: a reflected ?error= parameter is HTML-escaped', async () => {
  const { onRequestGet } = await import('../functions/api/auth/identity-callback.js');
  const payload = '<img src=x onerror=alert(1)>';
  const res = await onRequestGet({
    request: new Request(`https://x.test/api/auth/identity-callback?error=${encodeURIComponent(payload)}`),
    env: { DB: null, SESSION_SECRET: 'test-secret' },
  });
  const body = await res.text();
  assert.equal(res.status, 400);
  assert.ok(!body.includes('<img'), 'raw markup must not reach the page');
  assert.ok(body.includes('&lt;img'), 'it must appear escaped');
});

// Same class of bug in the Drive callback, found by an automated pass after
// the identity one was fixed: four values were interpolated raw. `error` is
// controlled by whoever sends the browser here, not only by Google.
test('drive callback: a reflected ?error= parameter is HTML-escaped', async () => {
  const { onRequestGet } = await import('../functions/api/drive/auth-callback.js');
  const payload = '<img src=x onerror=alert(1)>';
  const res = await onRequestGet({
    request: new Request(`https://x.test/api/drive/auth-callback?error=${encodeURIComponent(payload)}`),
    env: { DB: null, SESSION_SECRET: 'test-secret' },
  });
  const body = await res.text();
  assert.equal(res.status, 400);
  assert.ok(!body.includes('<img'), 'raw markup must not reach the page');
  assert.ok(body.includes('&lt;img'), 'it must appear escaped');
});

// Minor from the whole-branch review: the Drive callback set gate.passed
// before the 30-minute expiry check, so the "Session expired" page rendered
// the real prefix. Reaching it needs a valid unconsumed state, so exposure was
// nil -- but it is the same shape as the leak this file exists to prevent, so
// it stays closed and tested rather than argued about.
test('drive callback: an expired state renders no prefix', async () => {
  const { onRequestGet } = await import('../functions/api/drive/auth-callback.js');
  const PREFIX = 'zq7kp2';
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
  const db = {
    prepare(sql) {
      return {
        bind: () => ({
          first: async () => (/SELECT/i.test(sql) ? { state: 'st1', created_at: old } : null),
          run: async () => ({ success: true }),
        }),
      };
    },
  };
  const res = await onRequestGet({
    request: new Request('https://x.test/api/drive/auth-callback?code=c&state=st1'),
    env: { DB: db, SESSION_SECRET: 'test-secret', URL_PREFIX: PREFIX },
  });
  const body = await res.text();
  assert.ok(!body.includes(PREFIX), 'an expired state must not learn the prefix');
  assert.ok(!JSON.stringify([...res.headers]).includes(PREFIX), 'nor via headers');
});
