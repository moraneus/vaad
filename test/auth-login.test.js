import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPost } from '../functions/api/auth/login.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Fake D1 that records every statement. The apartment exists, but no
// credential row (renter or owner) holds a password hash.
function fakeDB({ isAdminApt = false } = {}) {
  const statements = [];
  return {
    statements,
    prepare(sql) {
      const entry = { sql, params: [] };
      statements.push(entry);
      return {
        bind(...params) { entry.params = params; return this; },
        async run() { return { success: true }; },
        async first() {
          if (/FROM apartments WHERE id = \?/i.test(sql) && /SELECT id, number/i.test(sql)) return { id: 'apt-1', number: '1' };
          if (/FROM apartment_admins/i.test(sql)) return isAdminApt ? { isAdmin: 1 } : null;
          // Real D1: the apartment exists, so the credential SELECT returns a
          // row whose hash is NULL (not no row). Pins `!credRow?.h` vs `!credRow`.
          if (/SELECT password_hash AS h/i.test(sql) && /FROM apartments WHERE id/i.test(sql)) return { h: null, s: null, i: null };
          if (/FROM owners WHERE id/i.test(sql)) return { id: 'own-1', name: 'Owner', h: null, s: null, i: null };
          return null; // apartment_owner_auth lookup / no rate-limit row
        },
        async all() { return { results: [] }; },
      };
    },
  };
}

async function call(body, opts) {
  const db = fakeDB(opts);
  const res = await onRequestPost({
    request: new Request('https://x.test/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env: { DB: db, SESSION_SECRET: 'test-secret' },
  });
  return { db, res };
}

const credentialWrites = (db) => db.statements.filter((s) =>
  /^\s*(INSERT\s+INTO\s+apartment_owner_auth|UPDATE\s+apartments\s+SET\s+password_hash)/i.test(s.sql));

test('tenant login with no stored credential is refused, and sets no password', async () => {
  const { db, res } = await call({ mode: 'tenant', apartmentId: 'apt-1', userKind: 'tenant', newPassword: 'Hunter2!x' });
  assert.equal(res.status, 401);
  assert.equal(credentialWrites(db).length, 0, 'no credential written');
  assert.equal((await res.json()).reason, 'no_initial_password', 'client keys off this to translate');
});

test('owner-kind login with no stored credential is refused too', async () => {
  const { db, res } = await call({ mode: 'tenant', apartmentId: 'apt-1', userKind: 'owner', newPassword: 'Hunter2!x' });
  assert.equal(res.status, 401);
  assert.equal(credentialWrites(db).length, 0);
});

test('an apartment in apartment_admins is refused on the same terms', async () => {
  const { db, res } = await call(
    { mode: 'tenant', apartmentId: 'apt-1', userKind: 'tenant', newPassword: 'Hunter2!x' },
    { isAdminApt: true },
  );
  assert.equal(res.status, 401);
  assert.equal(credentialWrites(db).length, 0);
});

test('refusals record a failed attempt against the rate-limit bucket', async () => {
  const { db } = await call({ mode: 'tenant', apartmentId: 'apt-1', userKind: 'tenant' });
  assert.ok(db.statements.some((x) => /INSERT INTO login_attempts/i.test(x.sql)), 'tenant refusal counted');
});

test('mode owner with no password is refused with reason, and counted', async () => {
  const { db, res } = await call({ mode: 'owner', ownerId: 'own-1', password: 'x' });
  assert.equal(res.status, 401);
  assert.equal((await res.json()).reason, 'no_initial_password');
  assert.ok(db.statements.some((x) => /INSERT INTO login_attempts/i.test(x.sql)), 'owner refusal counted');
});

// ---- public list endpoints must not reveal which credentials are unset ----
import { onRequestGet as aptsPublic } from '../functions/api/apartments-public.js';
import { onRequestGet as ownersPublic } from '../functions/api/owners-public.js';

const publicDB = (rows) => ({
  prepare() { return { async all() { return { results: rows }; } }; },
});
const callPublic = async (fn, rows) => {
  const res = await fn({ env: { DB: publicDB(rows) } });
  return { res };
};

test('the public apartment list never reveals which doors are unlocked', async () => {
  const { res } = await callPublic(aptsPublic, [
    { id: 'a1', number: '1', occupantType: 'renter', ownerId: 'o1', hasOauth: 0, hasOwnerOauth: 1 },
  ]);
  const { apartments } = await res.json();
  assert.ok(apartments.length === 1);
  // The fake returns whatever it is given, so assert on the SQL projection.
  let sql = '';
  await aptsPublic({ env: { DB: { prepare(s) { sql = s; return { async all() { return { results: [] }; } }; } } } });
  for (const k of ['a.number', 'occupantType', 'ownerId', 'hasOauth', 'hasOwnerOauth']) {
    assert.ok(sql.includes(k), `dropdown still needs ${k}`);
  }
  for (const k of ['hasPassword', 'hasOwnerPassword', 'hasOwnerAccountPwd', 'password_hash']) {
    assert.ok(!sql.includes(k), `${k} must not be projected`);
  }
});

test('the public owners list never reveals which owners have a password', async () => {
  let sql = '';
  const res = await ownersPublic({ env: { DB: { prepare(s) { sql = s; return { async all() { return { results: [{ id: 'o1', apartmentNumbers: '2,1', hasOauth: 1 }] }; } }; } } } });
  const { owners } = await res.json();
  assert.ok(!('hasPassword' in owners[0]), 'hasPassword must not be served');
  assert.ok(!sql.includes('password_hash'), 'password_hash must not be projected');
});

// ---- only Google-verified addresses may log in ----
const __dir = dirname(fileURLToPath(import.meta.url));
const CB_SRC = readFileSync(join(__dir, '../functions/api/auth/identity-callback.js'), 'utf8');
const loginIdx = CB_SRC.indexOf("purpose === 'login'");
assert.ok(loginIdx >= 0, 'login branch anchor must exist');
const loginEnd = CB_SRC.indexOf("purpose === 'reset'", loginIdx);
assert.ok(loginEnd > loginIdx, 'end-of-login-branch anchor must exist');
// Bounded to the login branch, comments stripped: only executable SQL counts.
const loginBranch = CB_SRC.slice(loginIdx, loginEnd).replace(/^\s*\/\/.*$/gm, '');

test('the OAuth login path consults only verified email tables', () => {
  assert.ok(!/FROM apartment_email|JOIN apartment_email/i.test(loginBranch),
    'apartment_email is an unverified opt-in and must not authenticate');
  assert.ok(!/owners WHERE LOWER\(login_email\)/i.test(loginBranch),
    'owners.login_email is admin-writable and unverified');
  assert.ok(/owner_recovery/i.test(loginBranch) && /apartment_recovery/i.test(loginBranch),
    'the verified tables remain');
  assert.ok(/admin_recovery/i.test(loginBranch), 'the master-admin path remains');
});

test('each identity side has exactly one surviving lookup', () => {
  const count = (re) => (loginBranch.match(re) || []).length;
  assert.equal(count(/owner_recovery/gi), 1, 'one owner lookup, the verified one');
  assert.equal(count(/apartment_recovery/gi), 1, 'one renter lookup, the verified one');
  assert.equal(count(/apartment_email/gi), 0);
  assert.equal(count(/login_email/gi), 0);
});

test('the Google button flag follows only verified recovery addresses', async () => {
  const capture = async (fn) => {
    let sql = '';
    await fn({ env: { DB: { prepare(s) { sql = s; return { async all() { return { results: [] }; } }; } } } });
    return sql;
  };
  const aptSql = await capture(aptsPublic);
  assert.ok(/apartment_recovery/i.test(aptSql), 'verified renter recovery still drives it');
  for (const sql of [aptSql, await capture(ownersPublic)]) {
    assert.ok(!/apartment_email/i.test(sql), 'the unverified opt-in must not light the button');
    assert.ok(!/login_email/i.test(sql), 'the admin-set owner address must not light it either');
    assert.ok(/owner_recovery|apartment_recovery/i.test(sql));
  }
});

// ---- OAuth state is bound to the browser by a nonce cookie ----
import { onRequestGet as identityCallback } from '../functions/api/auth/identity-callback.js';

// `stored` is the nonce column: a string, null (NULL column), or undefined
// (state row missing / already consumed).
async function callback({ state = 'id-abc', code = 'x', cookie = '', stored, rowExists = true }) {
  const statements = [];
  const db = {
    statements,
    prepare(sql) {
      const entry = { sql, params: [] };
      statements.push(entry);
      return {
        bind(...p) { entry.params = p; return this; },
        async run() { return { success: true }; },
        async first() {
          if (/FROM identity_oauth_state/i.test(sql) && rowExists) {
            const row = { purpose: 'login', scope: 'login', created_at: new Date().toISOString().slice(0, 19).replace('T', ' ') };
            if (/\bnonce\b/i.test(sql)) row.nonce = stored;
            return row;
          }
          return null;
        },
        async all() { return { results: [] }; },
      };
    },
  };
  const headers = cookie ? { cookie } : {};
  const res = await identityCallback({
    request: new Request(`https://x.test/api/auth/identity-callback?code=${code}&state=${state}`, { headers }),
    env: { DB: db, SESSION_SECRET: 'test-secret' },
  });
  return { res, db };
}

test('a callback with no nonce cookie is refused', async () => {
  const { res } = await callback({ cookie: '', stored: 'right' });
  assert.equal(res.status, 400);
});

test('a callback whose nonce does not match the stored one is refused', async () => {
  const { res } = await callback({ cookie: 'vaad_oauth_nonce=wrong', stored: 'right' });
  assert.equal(res.status, 400);
});

test('a state row with no stored nonce refuses even when the cookie is absent', async () => {
  const { res } = await callback({ cookie: '', stored: null });
  assert.equal(res.status, 400);
  const { res: res2 } = await callback({ cookie: 'vaad_oauth_nonce=anything', stored: null });
  assert.equal(res2.status, 400);
});

test('a matching nonce passes the gate and proceeds to the token exchange', async () => {
  // 500 (not 400) proves the nonce gate was passed: the failure is the
  // network-dependent exchange beyond it, which is as far as we can get here.
  // Do not "fix" this into a 200.
  const { res } = await callback({ cookie: 'vaad_oauth_nonce=right', stored: 'right' });
  assert.equal(res.status, 500);
});

test('the nonce cookie is expired once the gate passes, and not on refusal', async () => {
  const ok = await callback({ cookie: 'vaad_oauth_nonce=right', stored: 'right' });
  assert.match(ok.res.headers.get('set-cookie') || '', /vaad_oauth_nonce=;.*Max-Age=0/);
  const bad = await callback({ cookie: 'vaad_oauth_nonce=wrong', stored: 'right' });
  assert.equal(bad.res.headers.get('set-cookie'), null);
});

test('replaying a consumed state is refused even with the right nonce', async () => {
  const { res } = await callback({ cookie: 'vaad_oauth_nonce=right', rowExists: false });
  assert.equal(res.status, 400);
});

test('the nonce is checked before the token exchange, and selected from the row', () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(dir, '../functions/api/auth/identity-callback.js'), 'utf8');
  const start = src.indexOf('async function handleCallback');
  const end = src.indexOf('exchangeAndFetchEmail(env, code', start);
  assert.ok(start > -1 && end > start, 'anchors found');
  const slice = src.slice(start, end);
  assert.match(slice, /SELECT[^']*\bnonce\b[^']*FROM identity_oauth_state/, 'nonce is selected');
  assert.match(slice, /safeEqual/, 'compared with safeEqual before the exchange');
});

for (const f of ['oauth-login-init.js', 'identity-init.js']) {
  test(`${f} mints a nonce, stores it, and sets the cookie`, () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(join(dir, '../functions/api/auth/', f), 'utf8');
    const start = src.indexOf('const state = uid(');
    const end = src.indexOf('return res;', start);
    assert.ok(start > -1 && end > start, 'anchors found');
    const slice = src.slice(start, end);
    assert.match(slice, /randomToken\(32\)/);
    assert.match(slice, /INSERT INTO identity_oauth_state \([^)]*nonce/);
    assert.match(slice, /vaad_oauth_nonce/);
  });
}

// ---- reset-password policy ----
import { onRequestPost as resetPost } from '../functions/api/auth/reset-password.js';

function resetDB() {
  const statements = [];
  const future = new Date(Date.now() + 3600e3).toISOString();
  return {
    statements,
    prepare(sql) {
      const entry = { sql, params: [] };
      statements.push(entry);
      return {
        bind(...p) { entry.params = p; return this; },
        async run() { return { success: true }; },
        async first() {
          if (/FROM password_reset_tokens/i.test(sql)) return { id: 1, expiresAt: future, usedAt: null };
          if (/FROM apartment_password_reset_tokens/i.test(sql)) return { id: 1, apartmentId: 'apt-1', expiresAt: future, usedAt: null };
          if (/FROM apartment_owner_password_reset_tokens/i.test(sql)) return { id: 1, apartmentId: 'apt-1', expiresAt: future, usedAt: null };
          if (/FROM owner_password_reset_tokens/i.test(sql)) return { id: 1, ownerId: 'own-1', expiresAt: future, usedAt: null };
          return null;
        },
        async all() { return { results: [] }; },
      };
    },
  };
}

async function callReset(body) {
  const db = resetDB();
  const res = await resetPost({
    request: new Request('https://x.test/api/auth/reset-password', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }),
    env: { DB: db },
  });
  return { db, res };
}

const pwWrites = (db) => db.statements.filter((s) => /^\s*(UPDATE\s+(apartments|owners|admin_auth)\s+SET|INSERT\s+INTO\s+apartment_owner_auth)/i.test(s.sql));

const flavours = {
  'master admin': {},
  'renter': { apartmentId: 'apt-1' },
  'apartment owner': { apartmentId: 'apt-1', role: 'owner' },
  'first-class owner': { ownerId: 'own-1' },
};

for (const [name, extra] of Object.entries(flavours)) {
  test(`reset-password (${name}) enforces the same policy as change-password`, async () => {
    const { db, res } = await callReset({ token: 't', newPassword: 'abcd', ...extra });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.passwordPolicy.length, false, 'per-rule object returned for the UI validator');
    assert.equal(body.passwordPolicy.ok, false);
    assert.equal(pwWrites(db).length, 0, 'nothing written');
  });
  test(`reset-password (${name}) accepts a compliant password`, async () => {
    const { db, res } = await callReset({ token: 't', newPassword: 'Hunter2!x', ...extra });
    assert.equal(res.status, 200);
    assert.equal(pwWrites(db).length, 1, 'credential written');
  });
}

test('reset-password policy check precedes the token branching', () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(dir, '../functions/api/auth/reset-password.js'), 'utf8');
  const v = src.indexOf('validatePassword(newPassword)');
  const branch = src.indexOf('if (ownerId) {');
  assert.ok(v > -1 && branch > -1, 'anchors found');
  assert.ok(v < branch, 'validated before any branch');
  assert.doesNotMatch(src, /newPassword\.length < 4/);
});

// ---- residents must not receive committee notes or credential metadata ----
import { onRequestGet as aptsGet } from '../functions/api/apartments.js';
import { onRequestGet as ownersGet } from '../functions/api/owners.js';
import { signToken } from '../functions/lib/crypto.js';

const TF_SECRET = 'test-secret';
const TF_SID = 's-tf';

// Fake D1: records every statement; the sessions lookup returns a forged row.
function tfDB(session) {
  const statements = [];
  return {
    statements,
    prepare(sql) {
      const entry = { sql, params: [] };
      statements.push(entry);
      return {
        bind(...p) { entry.params = p; return this; },
        async run() { return { success: true }; },
        async first() { return /FROM sessions s/i.test(sql) ? session : null; },
        async all() { return { results: [] }; },
      };
    },
  };
}

async function tfCall(fn, path, role, over = {}) {
  const session = {
    id: TF_SID, role, apartmentId: role === 'tenant' ? 'apt-1' : null, userLabel: 't',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    userKind: 'tenant', ownerId: null, ...over,
  };
  const db = tfDB(session);
  const token = await signToken(JSON.stringify({ sid: TF_SID, exp: new Date(Date.now() + 3600_000).toISOString() }), TF_SECRET);
  const res = await fn({
    request: new Request('https://x.test/api/' + path, { headers: { cookie: 'vaad_session=' + token } }),
    env: { DB: db, SESSION_SECRET: TF_SECRET },
  });
  const sql = db.statements.find(s => new RegExp('FROM ' + path + ' ' + path[0], 'i').test(s.sql))?.sql;
  assert.ok(sql, 'the list SELECT was issued');
  return { res, sql };
}

const callApartments = (role, over) => tfCall(aptsGet, 'apartments', role, over);
const callOwners = (role, over) => tfCall(ownersGet, 'owners', role, over);

const APT_HIDDEN = ['a.notes', 'hasPassword', 'isAdmin', 'password_set_at', 'passwordSetAt', 'password_hash'];
const APT_KEPT = ['a.number', 'a.owner', 'a.phone', 'ae.email', 'ownerName', 'ownerPhone', 'ownerEmail', 'occupantType', 'assetType'];
const OWN_HIDDEN = ['o.notes', 'login_email', 'loginEmail', 'hasPassword', 'isAdmin', 'password_set_at', 'passwordSetAt', 'password_hash'];
const OWN_KEPT = ['o.name', 'o.phone', 'o.email'];

test('a tenant reading apartments gets no committee notes or credential state', async () => {
  const { res, sql } = await callApartments('tenant');
  assert.equal(res.status, 200);
  for (const col of APT_HIDDEN) assert.ok(!sql.includes(col), `${col} must not be projected for a tenant`);
  for (const col of APT_KEPT) assert.ok(sql.includes(col), `the resident directory keeps ${col}`);
});

test('an admin reading apartments still gets the full field list', async () => {
  const { res, sql } = await callApartments('admin');
  assert.equal(res.status, 200);
  for (const col of [...APT_HIDDEN.filter(c => c !== 'password_hash'), ...APT_KEPT]) {
    assert.ok(sql.includes(col), `admin must still receive ${col}`);
  }
});

test('an owner session gets the apartment tenant shape and does not throw', async () => {
  const { res, sql } = await callApartments('tenant', { apartmentId: null, userKind: 'owner', ownerId: 'own-1' });
  assert.equal(res.status, 200);
  assert.ok(!sql.includes('a.notes') && !sql.includes('hasPassword'));
  assert.ok(sql.includes('a.phone'));
});

test('a tenant reading owners gets no notes, login email or credential state', async () => {
  const { res, sql } = await callOwners('tenant');
  assert.equal(res.status, 200);
  for (const col of OWN_HIDDEN) assert.ok(!sql.includes(col), `${col} must not be projected for a tenant`);
  for (const col of OWN_KEPT) assert.ok(sql.includes(col), `the resident directory keeps ${col}`);
});

test('an admin reading owners still gets the full field list', async () => {
  const { res, sql } = await callOwners('admin');
  assert.equal(res.status, 200);
  for (const col of [...OWN_HIDDEN.filter(c => c !== 'password_hash'), ...OWN_KEPT]) {
    assert.ok(sql.includes(col), `admin must still receive ${col}`);
  }
});

test('an owner session gets the owners tenant shape and does not throw', async () => {
  const { res, sql } = await callOwners('tenant', { apartmentId: null, userKind: 'owner', ownerId: 'own-1' });
  assert.equal(res.status, 200);
  assert.ok(!sql.includes('o.notes') && !sql.includes('login_email'));
  assert.ok(sql.includes('o.name'));
});

test('write handlers keep returning the admin projection', () => {
  for (const [file, re] of [
    ['apartments.js', /\$\{ADMIN_FIELDS\} \$\{FROM_CLAUSE\} WHERE a\.id = \?/g],
    ['owners.js', /\$\{ADMIN_FIELDS\} FROM owners o WHERE o\.id = \?/g],
  ]) {
    const src = readFileSync(join(__dirname_tf, '../functions/api', file), 'utf8');
    assert.equal((src.match(re) || []).length, 2, `${file}: POST and PUT read back ADMIN_FIELDS`);
    assert.ok(!/SAFE_FIELDS/.test(src), `${file}: no stale SAFE_FIELDS`);
    assert.ok(/role === 'admin' \? ADMIN_FIELDS : TENANT_FIELDS/.test(src), `${file}: GET gates on role === 'admin'`);
  }
});
const __dirname_tf = dirname(fileURLToPath(import.meta.url));

test('GET /api/auth/me without a session does not leak adminUsesDefault', async () => {
  const { onRequestGet } = await import('../functions/api/auth/me.js');
  const db = {
    prepare() {
      return { bind() { return this; }, async first() { return { h: 'NEEDS_INIT' }; }, async all() { return { results: [] }; }, async run() { return { success: true }; } };
    },
  };
  const res = await onRequestGet({ request: new Request('https://x.test/api/auth/me'), env: { DB: db, SESSION_SECRET: 'test-secret' } });
  const body = await res.json();
  assert.equal(body.loggedIn, false);
  assert.equal('adminUsesDefault' in body, false);
});
