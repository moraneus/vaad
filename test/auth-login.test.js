import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPost } from '../functions/api/auth/login.js';
import { sessionCanActForApartment } from '../functions/lib/guard.js';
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
  const ins = db.statements.find((x) => /INSERT INTO login_attempts/i.test(x.sql));
  assert.ok(ins, 'tenant refusal counted');
  assert.ok(ins.params.includes('tenant:apt-1'), `bucket is tenant:apt-1, got ${JSON.stringify(ins.params)}`);
});

test('mode owner with no password is refused with reason, and counted', async () => {
  const { db, res } = await call({ mode: 'owner', ownerId: 'own-1', password: 'x' });
  assert.equal(res.status, 401);
  assert.equal((await res.json()).reason, 'no_initial_password');
  const ins = db.statements.find((x) => /INSERT INTO login_attempts/i.test(x.sql));
  assert.ok(ins, 'owner refusal counted');
  assert.ok(ins.params.includes('owner:own-1'), `bucket is owner:own-1, got ${JSON.stringify(ins.params)}`);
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
  const { res } = await callback({ cookie: 'vaad_oauth_nonce_id-abc=wrong', stored: 'right' });
  assert.equal(res.status, 400);
});

test('a state row with no stored nonce refuses even when the cookie is absent', async () => {
  const { res } = await callback({ cookie: '', stored: null });
  assert.equal(res.status, 400);
  const { res: res2 } = await callback({ cookie: 'vaad_oauth_nonce_id-abc=anything', stored: null });
  assert.equal(res2.status, 400);
});

test('a matching nonce passes the gate and proceeds to the token exchange', async () => {
  // 500 (not 400) proves the nonce gate was passed: the failure is the
  // network-dependent exchange beyond it, which is as far as we can get here.
  // Do not "fix" this into a 200.
  const { res } = await callback({ cookie: 'vaad_oauth_nonce_id-abc=right', stored: 'right' });
  assert.equal(res.status, 500);
});

test('the nonce cookie is expired once the gate passes, and not on refusal', async () => {
  const ok = await callback({ cookie: 'vaad_oauth_nonce_id-abc=right', stored: 'right' });
  assert.match(ok.res.headers.get('set-cookie') || '', /vaad_oauth_nonce_id-abc=;.*Max-Age=0/);
  const bad = await callback({ cookie: 'vaad_oauth_nonce_id-abc=wrong', stored: 'right' });
  assert.equal(bad.res.headers.get('set-cookie'), null);
});

test('parallel flows keep separate nonce cookies; a cookie for another state does not satisfy this one', async () => {
  const both = 'vaad_oauth_nonce_id-other=zzz; vaad_oauth_nonce_id-abc=right';
  const ok = await callback({ cookie: both, stored: 'right' });
  assert.equal(ok.res.status, 500, 'own cookie found beside a sibling flow\'s');
  assert.match(ok.res.headers.get('set-cookie') || '', /vaad_oauth_nonce_id-abc=;.*Max-Age=0/, 'only this flow\'s cookie is cleared');
  const wrong = await callback({ cookie: 'vaad_oauth_nonce_id-other=right', stored: 'right' });
  assert.equal(wrong.res.status, 400);
});

test('replaying a consumed state is refused even with the right nonce', async () => {
  const { res } = await callback({ cookie: 'vaad_oauth_nonce_id-abc=right', rowExists: false });
  assert.equal(res.status, 400);
});

test('the nonce is checked before the token exchange, and selected from the row', () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(dir, '../functions/api/auth/identity-callback.js'), 'utf8');
  const start = src.indexOf('function handleCallback');
  const end = src.indexOf('await exchange(env, code', start);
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
    assert.match(slice, /vaad_oauth_nonce_\$\{state\}/, 'cookie is keyed by state');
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

// ---- task 8: one master-admin predicate ----
import { requireMasterAdmin, isMasterAdmin } from '../functions/lib/guard.js';
import { createSession } from '../functions/lib/session.js';
import { readdirSync, statSync } from 'node:fs';
import { onRequestPost as wipePost } from '../functions/api/admin/reset.js';
import { onRequestGet as revealGet } from '../functions/api/admin/reveal-password.js';
import { onRequestPost as bulkResetPost } from '../functions/api/admin/bulk-reset-passwords.js';
import { onRequestPost as bulkPaidPost } from '../functions/api/admin/bulk-mark-paid.js';
import { onRequestGet as exportGet } from '../functions/api/admin/export-documents.js';
import { onRequestPost as resetAptPost } from '../functions/api/auth/reset-apartment.js';
import { onRequestPost as changePwPost } from '../functions/api/auth/change-password.js';
import { onRequestDelete as ownerDelete } from '../functions/api/owners.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'test-secret';

// A DB whose session lookup returns `row` exactly as loadSession's SELECT
// would shape it. The cookie is minted by the real createSession, and the row
// is read back by the real loadSession, so nothing about the session is faked
// except the stored column values.
function sessionDB(row, extra = {}) {
  const statements = [];
  const db = {
    statements,
    prepare(sql) {
      const entry = { sql, params: [] };
      statements.push(entry);
      return {
        bind(...p) { entry.params = p; return this; },
        async run() { return { success: true, meta: {} }; },
        async first() {
          if (/FROM sessions s/i.test(sql)) return row && { id: 's-1', expiresAt: new Date(Date.now() + 3600e3).toISOString(), ...row };
          if (extra.first) return extra.first(sql);
          return null;
        },
        async all() { return { results: extra.all ? extra.all(sql) : [] }; },
      };
    },
  };
  return db;
}
async function asSession(row, { url = 'https://x.test/api/x', method = 'GET', body, extra } = {}) {
  const db = sessionDB(row, extra);
  const env = { DB: db, SESSION_SECRET: SECRET };
  const minted = await createSession(sessionDB(null), { role: 'admin', userLabel: 'x' }, env, new Request(url));
  const request = new Request(url, {
    method,
    headers: { cookie: `vaad_session=${minted.token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { db, env, request };
}

// The shapes loadSession really yields (see session.js and login.js:223).
const MASTER = { role: 'admin', apartmentId: null, userLabel: 'מנהל', userKind: 'tenant', ownerId: null };
const OWNER_ADMIN = { role: 'admin', apartmentId: null, userLabel: 'owner', userKind: 'owner', ownerId: 'own-1' };
const ORPHAN = { role: 'admin', apartmentId: null, userLabel: 'owner', userKind: 'owner', ownerId: null };
const APT_ADMIN = { role: 'admin', apartmentId: 'apt-1', userLabel: '1', userKind: 'tenant', ownerId: null };
const TENANT = { role: 'tenant', apartmentId: 'apt-1', userLabel: '1', userKind: 'tenant', ownerId: null };

test('an owner-admin session is refused by requireMasterAdmin', async () => {
  const { env, request } = await asSession(OWNER_ADMIN);
  const r = await requireMasterAdmin(env, request);
  assert.equal(r.error?.status, 403);
});

test('an orphaned owner session (ownerId already cascaded away) is still refused', async () => {
  const { env, request } = await asSession(ORPHAN);
  const r = await requireMasterAdmin(env, request);
  assert.equal(r.error?.status, 403, 'userKind must be consulted, not just ownerId');
});

test('an apartment-admin is refused and the real master admin is admitted', async () => {
  const a = await asSession(APT_ADMIN);
  assert.equal((await requireMasterAdmin(a.env, a.request)).error?.status, 403);
  const m = await asSession(MASTER);
  const ok = await requireMasterAdmin(m.env, m.request);
  assert.ok(!ok.error, 'the real master admin must still get through');
  assert.equal(ok.sess.role, 'admin');
});

test('requireMasterAdmin: no session is 401, a tenant is 403', async () => {
  const n = await requireMasterAdmin({ DB: sessionDB(null), SESSION_SECRET: SECRET }, new Request('https://x.test/'));
  assert.equal(n.error?.status, 401);
  const t = await asSession(TENANT);
  assert.equal((await requireMasterAdmin(t.env, t.request)).error?.status, 403);
});

test('isMasterAdmin agrees with the guard on every shape', () => {
  assert.equal(isMasterAdmin(MASTER), true);
  for (const s of [OWNER_ADMIN, ORPHAN, APT_ADMIN, TENANT, null]) assert.equal(isMasterAdmin(s), false);
});

// Every endpoint, driven through the real loadSession. Refused shapes get 403;
// the master admin must get PAST the guard (anything but 401/403).
const ENDPOINTS = [
  ['admin/reset', wipePost, { method: 'POST', body: { confirm: 'nope' } }],
  ['admin/reveal-password', revealGet, { method: 'GET' }],
  ['admin/bulk-reset-passwords', bulkResetPost, { method: 'POST', body: {} }],
  ['admin/bulk-mark-paid', bulkPaidPost, { method: 'POST', body: {} }],
  ['admin/export-documents', exportGet, { method: 'GET' }],
  ['auth/reset-apartment', resetAptPost, { method: 'POST', body: {} }],
  ['auth/change-password', changePwPost, { method: 'POST', body: { kind: 'admin', newPassword: 'Hunter2!xy' } }],
];
for (const [name, handler, opts] of ENDPOINTS) {
  test(`${name}: owner-admin, orphan and apartment-admin are refused; master admin is let through`, async () => {
    for (const [label, row] of [['owner-admin', OWNER_ADMIN], ['orphan', ORPHAN], ['apartment-admin', APT_ADMIN]]) {
      const s = await asSession(row, opts);
      const res = await handler({ request: s.request, env: s.env });
      assert.equal(res.status, 403, `${label} must be refused by ${name}`);
      assert.equal((await res.json()).error, 'אין הרשאה', `${label}: refused by the master-admin guard itself`);
    }
    const m = await asSession(MASTER, opts);
    let status, msg = '';
    try {
      const res = await handler({ request: m.request, env: m.env });
      status = res.status;
      if (status === 403 || status === 401) msg = (await res.json()).error;
    } catch { status = 'past-guard-threw'; }
    // change-password has its own, different 403 (recovery email) after the guard.
    assert.ok(msg !== 'אין הרשאה' && status !== 401, `master admin must pass the guard of ${name} (got ${status} ${msg})`);
  });
}

test('reset.js refuses an owner-admin without touching a single data table', async () => {
  const s = await asSession(OWNER_ADMIN, { method: 'POST', body: { confirm: 'I-AGREE-TO-WIPE' } });
  const res = await wipePost({ request: s.request, env: s.env });
  assert.equal(res.status, 403);
  assert.ok(!s.db.statements.some((x) => /DELETE FROM (?!sessions)/i.test(x.sql)), 'nothing wiped');
});

function* walk(dir) {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) yield* walk(p); else if (p.endsWith('.js')) yield p;
  }
}

// A line is a hand-rolled master-admin predicate if it compares role to
// 'admin' AND tests the session's apartmentId bare (not compared to another
// value), in either order, with or without an `r.` prefix, without also
// consulting ownerId/userKind or going through the shared helper.
function handRolled(line) {
  return /\.role\s*[!=]==\s*'admin'/.test(line)
    && /\bsess\.apartmentId\b(?!\s*[!=]==)/.test(line)
    && !/ownerId|userKind|isMasterAdmin|requireMasterAdmin/.test(line);
}

test('the scanner flags reworded variants and spares legitimate checks', () => {
  assert.ok(handRolled("if (!sess || sess.role !== 'admin' || sess.apartmentId) return x;"));
  assert.ok(handRolled("if (r.sess.apartmentId || r.sess.role !== 'admin') return x;"));
  assert.ok(handRolled("if (sess.apartmentId || !sess || sess.role !== 'admin') return x;"));
  assert.ok(!handRolled("if (r.sess.role !== 'admin' && r.sess.apartmentId !== apartmentId) {"));
  assert.ok(!handRolled("(sess.role === 'admin' && !sess.apartmentId && !sess.ownerId) ? 'admin'"));
});

test('no endpoint, in either tree, hand-rolls the master-admin check any more', () => {
  for (const tree of ['functions/api', 'demo/functions/api']) {
    const files = [...walk(join(ROOT, tree))];
    assert.ok(files.length > 20, `${tree}: scanner found only ${files.length} files; the scan would be vacuous`);
    assert.ok(files.some((f) => f.endsWith('admin/reveal-password.js')), `${tree}: scan must include a known site`);
    const hits = files.filter((f) => readFileSync(f, 'utf8').split('\n').some(handRolled));
    assert.deepEqual(hits, [], `${tree}: these must call requireMasterAdmin / isMasterAdmin instead`);
  }
});

import { onRequestPost as ownerResetPwPost } from '../functions/api/owners-reset-password.js';

test('owner password reset is master-admin only: no password written, no session deleted', async () => {
  const url = 'https://x.test/api/owners-reset-password';
  const extra = { first: (sql) => (/FROM owners WHERE id/i.test(sql) ? { id: 'own-2', name: 'Other' } : null) };
  const writes = (db) => db.statements.filter((x) => /UPDATE owners|DELETE FROM sessions|user_password_secrets/i.test(x.sql));
  for (const row of [OWNER_ADMIN, ORPHAN, APT_ADMIN]) {
    const s = await asSession(row, { method: 'POST', url, body: { ownerId: 'own-2' }, extra });
    const res = await ownerResetPwPost({ request: s.request, env: s.env });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, 'אין הרשאה', 'refused by the guard, not by something later');
    assert.deepEqual(writes(s.db), [], 'no password written, no session deleted');
  }
  const m = await asSession(MASTER, { method: 'POST', url, body: { ownerId: 'own-2' }, extra });
  m.env.PBKDF2_ITERATIONS = '1000';
  m.env.PASSWORD_STASH_KEY = m.env.PASSWORD_STASH_KEY || 'k';
  const ok = await ownerResetPwPost({ request: m.request, env: m.env });
  assert.equal(ok.status, 200);
  assert.ok((await ok.json()).initialPassword);
  assert.ok(writes(m.db).some((x) => /UPDATE owners/i.test(x.sql)), 'master admin does write');
});

// Capability-keyed complement to the shape scan above: the gap it cannot see
// is an endpoint that never hand-rolled anything. Any handler that imports a
// credential-minting/reading helper must use requireMasterAdmin, so a promoted
// owner-admin cannot replace or read another principal's password.
// Exempt, exactly these two: they issue the initial credential for a principal
// the caller has just created, not a reset/reveal of an existing one.
const CREDENTIAL_EXEMPT = ['api/owners.js', 'api/apartments.js'];
const CREDENTIAL_HELPERS = /import\s*\{[^}]*\b(generateRandomPassword|stashPassword|revealPassword)\b[^}]*\}/;

test('every endpoint that resets or reveals a credential uses requireMasterAdmin', () => {
  for (const tree of ['functions/api', 'demo/functions/api']) {
    const files = [...walk(join(ROOT, tree))];
    assert.ok(files.length > 20, `${tree}: scanner found only ${files.length} files; the scan would be vacuous`);
    const users = files.filter((f) => CREDENTIAL_HELPERS.test(readFileSync(f, 'utf8')));
    assert.ok(users.length >= 5, `${tree}: only ${users.length} credential-handling files found; the scan would be vacuous`);
    for (const x of CREDENTIAL_EXEMPT) assert.ok(users.some((f) => f.endsWith(x)), `${tree}: exemption ${x} no longer matches a credential file`);
    const offenders = users
      .filter((f) => !CREDENTIAL_EXEMPT.some((x) => f.endsWith(x)))
      .filter((f) => !/\brequireMasterAdmin\(/.test(readFileSync(f, 'utf8')));
    assert.deepEqual(offenders, [], `${tree}: these reset/reveal credentials and must call requireMasterAdmin`);
  }
});

test('owner DELETE is master-admin only: owner-admin and apartment-admin refused, master succeeds', async () => {
  const url = 'https://x.test/api/owners?id=own-1';
  for (const row of [OWNER_ADMIN, ORPHAN, APT_ADMIN]) {
    const s = await asSession(row, { method: 'DELETE', url });
    const res = await ownerDelete({ request: s.request, env: s.env });
    assert.equal(res.status, 403);
    assert.ok(!s.db.statements.some((x) => /DELETE FROM (owners|sessions)/i.test(x.sql)), 'nothing deleted');
  }
  const m = await asSession(MASTER, { method: 'DELETE', url });
  assert.equal((await ownerDelete({ request: m.request, env: m.env })).status, 200);
});

test('deleting an owner removes their sessions', async () => {
  const s = await asSession(MASTER, { method: 'DELETE', url: 'https://x.test/api/owners?id=own-1' });
  const res = await ownerDelete({ request: s.request, env: s.env });
  assert.equal(res.status, 200);
  const del = s.db.statements.find((x) => /DELETE FROM sessions/i.test(x.sql));
  assert.ok(del, 'orphaned admin sessions must not survive the owner');
  assert.match(del.sql, /session_owner/i);
  assert.deepEqual(del.params, ['own-1']);
  const iSess = s.db.statements.indexOf(del);
  const iOwner = s.db.statements.findIndex((x) => /DELETE FROM owners/i.test(x.sql));
  assert.ok(iSess < iOwner, 'sessions must go before the owner row (the cascade would hide them afterwards)');
});

// ---- task 1: admin bootstrap — a real password before the admin surface opens ----
import { requireAdmin } from '../functions/lib/guard.js';
import { hashPassword } from '../functions/lib/crypto.js';
import { onRequestGet as meGet } from '../functions/api/auth/me.js';
import { onRequestPost as twoFaInitPost } from '../functions/api/auth/2fa-setup-init.js';

// Stateful fake: admin_auth is a mutable row so a test can log in, change the
// password and then hit a guarded endpoint against the SAME database.
function bootDB({ stored = 'NEEDS_INIT', salt = 'NEEDS_INIT', iterations = 1, recoveryEmail = null, session = MASTER } = {}) {
  const auth = { h: stored, s: salt, i: iterations };
  const statements = [];
  return {
    statements, auth,
    async batch(stmts) { const out = []; for (const x of stmts) out.push(await x.run()); return out; },
    prepare(sql) {
      const entry = { sql, params: [] };
      statements.push(entry);
      return {
        bind(...p) { entry.params = p; return this; },
        async run() {
          if (/UPDATE\s+admin_auth\s+SET\s+password_hash/i.test(sql)) {
            if (/password_hash = 'NEEDS_INIT'/.test(sql) && auth.h !== 'NEEDS_INIT') return { success: true, meta: { changes: 0 } };
            [auth.h, auth.s, auth.i] = entry.params;
          }
          return { success: true, meta: { changes: 1 } };
        },
        async first() {
          if (/FROM sessions s/i.test(sql)) return { id: 's-1', expiresAt: new Date(Date.now() + 3600e3).toISOString(), adminUnset: auth.h === 'NEEDS_INIT' ? 1 : 0, ...session };
          if (/FROM admin_auth/i.test(sql)) return { h: auth.h, s: auth.s, i: auth.i, password_hash: auth.h };
          if (/FROM admin_recovery/i.test(sql)) return recoveryEmail ? { email: recoveryEmail } : null;
          return null;
        },
        async all() { return { results: [] }; },
      };
    },
  };
}
const adminAuthWrites = (db) => db.statements.filter((s) => /UPDATE\s+admin_auth\s+SET\s+password_hash/i.test(s.sql));
const BOOT_INITIAL = 'Init-Pass-9!';
const BOOT_ENV = (db) => ({ DB: db, SESSION_SECRET: SECRET, PBKDF2_ITERATIONS: '1000', INITIAL_ADMIN_PASSWORD: BOOT_INITIAL });
async function cookieFor(db) {
  const minted = await createSession(sessionDB(null), { role: 'admin', userLabel: 'x' }, BOOT_ENV(db), new Request('https://x.test/'));
  return `vaad_session=${minted.token}`;
}
async function bootLogin(db, password, env = BOOT_ENV(db)) {
  return onRequestPost({
    request: new Request('https://x.test/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'admin', password }) }),
    env,
  });
}
async function bootChange(db, body) {
  return changePwPost({
    request: new Request('https://x.test/api/auth/change-password', { method: 'POST', headers: { cookie: await cookieFor(db), 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    env: BOOT_ENV(db),
  });
}
async function bootGuard(db) {
  return requireAdmin(BOOT_ENV(db), new Request('https://x.test/', { headers: { cookie: await cookieFor(db) } }));
}

test('bootstrap login accepts INITIAL_ADMIN_PASSWORD, flags mustSetPassword and does NOT store a hash', async () => {
  const db = bootDB();
  const res = await bootLogin(db, BOOT_INITIAL);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).mustSetPassword, true);
  assert.equal(adminAuthWrites(db).length, 0, 'sentinel must survive');
  assert.equal(db.auth.h, 'NEEDS_INIT');
  assert.ok(db.statements.some((s) => /INSERT INTO sessions/i.test(s.sql)), 'a session is created');
});

test('bootstrap login with a wrong password is 401, names no password, and records a failed attempt', async () => {
  const db = bootDB();
  const res = await bootLogin(db, 'nope');
  assert.equal(res.status, 401);
  const msg = (await res.json()).error;
  assert.ok(!/1234/.test(msg) && !msg.includes(BOOT_INITIAL));
  assert.ok(db.statements.some((s) => /login_attempts|failed/i.test(s.sql) && /INSERT|UPDATE/i.test(s.sql)), 'failed attempt recorded');
  assert.equal(adminAuthWrites(db).length, 0);
  assert.ok(!db.statements.some((s) => /INSERT INTO sessions/i.test(s.sql)), 'no session opened');
});

test('bootstrap login REFUSES 1234 outright, even when it is what INITIAL_ADMIN_PASSWORD is not', async () => {
  const db = bootDB();
  const res = await bootLogin(db, '1234');
  assert.equal(res.status, 401);
  assert.ok(!db.statements.some((s) => /INSERT INTO sessions/i.test(s.sql)));
  assert.ok(!res.headers.get('set-cookie'));
});

test('bootstrap login with INITIAL_ADMIN_PASSWORD unset refuses EVERY password (fail closed)', async () => {
  for (const pw of ['1234', BOOT_INITIAL, 'undefined', 'x']) {
    for (const initial of [undefined, '']) {
      const db = bootDB();
      const res = await bootLogin(db, pw, { ...BOOT_ENV(db), INITIAL_ADMIN_PASSWORD: initial });
      assert.ok(res.status >= 400, `refused ${JSON.stringify(pw)} / ${JSON.stringify(initial)}`);
      assert.ok(!res.headers.get('set-cookie'));
      assert.ok(!db.statements.some((s) => /INSERT INTO sessions/i.test(s.sql)), 'no session');
      assert.ok(db.statements.some((s) => /login_attempts|failed/i.test(s.sql) && /INSERT|UPDATE/i.test(s.sql)), 'failed attempt recorded');
      assert.match((await res.json()).error, /INITIAL_ADMIN_PASSWORD/, 'tells the operator which secret to set');
    }
  }
});

test('no default credential literal anywhere in the login handler', () => {
  const src = readFileSync(join(ROOT, 'functions/api/auth/login.js'), 'utf8');
  assert.ok(!/1234/.test(src));
  assert.ok(/safeEqual\(/.test(src) && !/password !==/.test(src), 'constant-time compare');
});

test('a normal login with a real password carries no mustSetPassword', async () => {
  const h = await hashPassword('Real-pass-1!', 1000);
  const res = await bootLogin(bootDB({ stored: h.hash, salt: h.salt, iterations: h.iterations }), 'Real-pass-1!');
  assert.equal(res.status, 200);
  assert.ok(!(await res.json()).mustSetPassword);
});

test('requireAdmin refuses the master admin while the sentinel stands, with the reason code', async () => {
  const r = await bootGuard(bootDB());
  assert.equal(r.error.status, 403);
  assert.equal((await r.error.json()).reason, 'password_change_required');
});

test('requireMasterAdmin refuses the same way (reveal-password must not open mid-bootstrap)', async () => {
  const db = bootDB();
  const r = await requireMasterAdmin(BOOT_ENV(db), new Request('https://x.test/', { headers: { cookie: await cookieFor(db) } }));
  assert.equal(r.error.status, 403);
  assert.equal((await r.error.json()).reason, 'password_change_required');
});

test('requireAdmin still admits the master admin whose password is real', async () => {
  const h = await hashPassword('Real-pass-1!', 1000);
  const r = await bootGuard(bootDB({ stored: h.hash, salt: h.salt, iterations: h.iterations }));
  assert.ok(!r.error, 'a real admin must not be locked out');
  assert.equal(r.sess.role, 'admin');
});

test('the sentinel does not lock out apartment-admins or tenants who authenticated with their own credentials', async () => {
  const r = await bootGuard(bootDB({ session: APT_ADMIN }));
  assert.ok(!r.error, 'apartment-admin passes');
});

test('a real endpoint that uses requireAdmin answers 403 password_change_required mid-bootstrap', async () => {
  const db = bootDB();
  const res = await twoFaInitPost({
    request: new Request('https://x.test/api/auth/2fa-setup-init', { method: 'POST', headers: { cookie: await cookieFor(db), 'content-type': 'application/json' }, body: '{}' }),
    env: BOOT_ENV(db),
  });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).reason, 'password_change_required');
});

test('change-password sets the first admin password with no currentPassword and no Google recovery', async () => {
  const db = bootDB({ recoveryEmail: null });
  const res = await bootChange(db, { kind: 'admin', newPassword: 'Hunter2!x' });
  assert.equal(res.status, 200);
  assert.equal(adminAuthWrites(db).length, 1, 'the real hash is written');
  assert.notEqual(db.auth.h, 'NEEDS_INIT');
});

test('full bootstrap: initial-password login -> blocked -> set password -> admin surface opens -> login with new password', async () => {
  const db = bootDB();
  assert.equal((await bootLogin(db, BOOT_INITIAL)).status, 200);
  assert.equal((await bootGuard(db)).error.status, 403);
  assert.equal((await bootChange(db, { kind: 'admin', newPassword: 'Hunter2!x' })).status, 200);
  assert.ok(!(await bootGuard(db)).error, 'guard opens after the change');
  const again = await bootLogin(db, 'Hunter2!x');
  assert.equal(again.status, 200);
  assert.ok(!(await again.json()).mustSetPassword);
  assert.equal((await bootLogin(db, BOOT_INITIAL)).status, 401, 'the initial password no longer works once a real one is set');
});

test('bootstrap change still enforces the password policy', async () => {
  const db = bootDB();
  assert.equal((await bootChange(db, { kind: 'admin', newPassword: 'weak' })).status, 400);
  assert.equal(adminAuthWrites(db).length, 0);
});

test('bootstrap bypass is for the master admin only: an owner-admin cannot set it', async () => {
  const db = bootDB({ session: OWNER_ADMIN });
  const res = await bootChange(db, { kind: 'admin', newPassword: 'Hunter2!x' });
  assert.equal(res.status, 403);
  assert.equal(adminAuthWrites(db).length, 0);
});

test('the Google-recovery gate still applies once a real password exists', async () => {
  const h = await hashPassword('Real-pass-1!', 1000);
  const db = bootDB({ stored: h.hash, salt: h.salt, iterations: h.iterations, recoveryEmail: null });
  const res = await bootChange(db, { kind: 'admin', currentPassword: 'Real-pass-1!', newPassword: 'Hunter2!x' });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).requiresIdentityVerification, true);
  assert.equal(adminAuthWrites(db).length, 0);
});

test('with a real password and a recovery email, currentPassword is still required and checked', async () => {
  const h = await hashPassword('Real-pass-1!', 1000);
  const mk = () => bootDB({ stored: h.hash, salt: h.salt, iterations: h.iterations, recoveryEmail: 'a@b.c' });
  const bad = mk();
  assert.equal((await bootChange(bad, { kind: 'admin', currentPassword: 'wrong', newPassword: 'Hunter2!x' })).status, 401);
  assert.equal(adminAuthWrites(bad).length, 0);
  const none = mk();
  assert.equal((await bootChange(none, { kind: 'admin', newPassword: 'Hunter2!x' })).status, 401);
  const good = mk();
  assert.equal((await bootChange(good, { kind: 'admin', currentPassword: 'Real-pass-1!', newPassword: 'Hunter2!x' })).status, 200);
});

async function bootMe(db, authed = true) {
  const headers = authed ? { cookie: await cookieFor(db) } : {};
  return (await meGet({ request: new Request('https://x.test/api/auth/me', { headers }), env: BOOT_ENV(db) })).json();
}
test('GET /api/auth/me reports mustSetPassword for the master admin while the sentinel stands', async () => {
  assert.equal((await bootMe(bootDB())).mustSetPassword, true);
});
test('GET /api/auth/me does not flag a real-password admin, an apartment-admin, or an anonymous caller', async () => {
  const h = await hashPassword('Real-pass-1!', 1000);
  assert.ok(!(await bootMe(bootDB({ stored: h.hash, salt: h.salt, iterations: h.iterations }))).mustSetPassword);
  assert.ok(!(await bootMe(bootDB({ session: APT_ADMIN }))).mustSetPassword);
  const anon = await bootMe(bootDB(), false);
  assert.equal(anon.loggedIn, false);
  assert.equal('mustSetPassword' in anon, false);
});

// ---- task 1 fix round: real SQL against the real schema (node:sqlite) ----
import { DatabaseSync } from 'node:sqlite';

// schema.sql cannot initialise a fresh DB in one pass (it reads a table before
// creating it), so apply it statement by statement over a few passes, skipping
// what fails, until nothing more applies. Every table these tests touch comes
// from the real file.
function realDB() {
  const sqlite = new DatabaseSync(':memory:');
  let pending = readFileSync(join(ROOT, 'schema.sql'), 'utf8')
    .replace(/^\s*--.*$/gm, '').split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean);
  for (let pass = 0; pass < 6 && pending.length; pass++) {
    pending = pending.filter((stmt) => { try { sqlite.exec(stmt); return false; } catch { return true; } });
  }
  const db = {
    sqlite,
    async batch(stmts) {
      sqlite.exec('BEGIN');
      try { const out = []; for (const x of stmts) out.push(await x.run()); sqlite.exec('COMMIT'); return out; }
      catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    },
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
  return db;
}
const sessionIds = (db) => db.sqlite.prepare('SELECT id FROM sessions ORDER BY id').all().map((r) => r.id);
async function realLogin(db, password = BOOT_INITIAL) {
  const res = await bootLogin(db, password);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  return { res, cookie };
}
const realChange = (db, cookie, body) => changePwPost({
  request: new Request('https://x.test/api/auth/change-password', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  env: BOOT_ENV(db),
});
function seedSentinel(db) {
  db.sqlite.exec("INSERT OR REPLACE INTO admin_auth (id, password_hash, password_salt, iterations) VALUES (1, 'NEEDS_INIT', 'NEEDS_INIT', 1)");
}

test('real SQL: loadSession reports adminUnset=1 on the sentinel and 0 once a real hash is stored', async () => {
  const db = realDB(); seedSentinel(db);
  const { cookie } = await realLogin(db);
  const read = () => meGet({ request: new Request('https://x.test/api/auth/me', { headers: { cookie } }), env: BOOT_ENV(db) }).then((r) => r.json());
  assert.equal((await read()).mustSetPassword, true);
  db.sqlite.exec("UPDATE admin_auth SET password_hash = 'real'");
  assert.ok(!(await read()).mustSetPassword);
});

test('setting the first password evicts every other master-admin session, and only those', async () => {
  const db = realDB(); seedSentinel(db);
  const mine = await realLogin(db);
  const attacker = await realLogin(db);
  // Sessions that must survive: a tenant, an apartment-admin row, an owner session.
  db.sqlite.exec(`
    INSERT INTO sessions (id, role, apartment_id, user_label, expires_at) VALUES
      ('keep-tenant', 'tenant', 'apt-1', '1', '2999-01-01'),
      ('keep-aptadmin', 'admin', 'apt-1', '1', '2999-01-01'),
      ('keep-owner', 'admin', NULL, 'o', '2999-01-01');
    INSERT INTO owners (id, name) VALUES ('own-1', 'O');
    INSERT INTO session_owner (session_id, owner_id) VALUES ('keep-owner', 'own-1');`);
  assert.equal((await realChange(db, mine.cookie, { kind: 'admin', newPassword: 'Hunter2!x' })).status, 200);
  const ids = sessionIds(db);
  assert.equal(ids.length, 4, `kept: ${ids}`);
  for (const k of ['keep-tenant', 'keep-aptadmin', 'keep-owner']) assert.ok(ids.includes(k), k);
  // The attacker's cookie no longer resolves to a session at all.
  const after = await meGet({ request: new Request('https://x.test/api/auth/me', { headers: { cookie: attacker.cookie } }), env: BOOT_ENV(db) });
  assert.equal((await after.json()).loggedIn, false);
  const mineAfter = await meGet({ request: new Request('https://x.test/api/auth/me', { headers: { cookie: mine.cookie } }), env: BOOT_ENV(db) });
  assert.equal((await mineAfter.json()).loggedIn, true, 'the session that set the password survives');
});

test('setting the first password clears a recovery address registered during the window', async () => {
  const db = realDB(); seedSentinel(db);
  db.sqlite.exec("INSERT OR REPLACE INTO admin_recovery (id, email, verified_at) VALUES (1, 'attacker@x.test', datetime('now'))");
  const { cookie } = await realLogin(db);
  assert.equal((await realChange(db, cookie, { kind: 'admin', newPassword: 'Hunter2!x' })).status, 200);
  const r = db.sqlite.prepare('SELECT email, verified_at FROM admin_recovery WHERE id = 1').get();
  assert.ok(!r?.email && !r?.verified_at, 'recovery address cleared');
});

test('a later, non-bootstrap change keeps the registered recovery address and other sessions', async () => {
  const db = realDB();
  const h = await hashPassword('Real-pass-1!', 1000);
  db.sqlite.prepare("INSERT OR REPLACE INTO admin_auth (id, password_hash, password_salt, iterations) VALUES (1, ?, ?, ?)").run(h.hash, h.salt, h.iterations);
  db.sqlite.exec("INSERT OR REPLACE INTO admin_recovery (id, email, verified_at) VALUES (1, 'me@x.test', datetime('now'))");
  const a = await realLogin(db, 'Real-pass-1!');
  const b = await realLogin(db, 'Real-pass-1!');
  const res = await realChange(db, a.cookie, { kind: 'admin', currentPassword: 'Real-pass-1!', newPassword: 'Hunter2!x' });
  assert.equal(res.status, 200);
  assert.equal(db.sqlite.prepare('SELECT email FROM admin_recovery WHERE id = 1').get().email, 'me@x.test');
  assert.equal(sessionIds(db).length, 2, 'ordinary changes do not log other sessions out');
  void b;
});

// Fake D1 that really evaluates the link lookup against the given pairs, so a
// helper that ignored the owner/apartment binding would fail the negative cases.
function linkDB(pairs) {
  return {
    prepare(sql) {
      return {
        bind(...p) { this.p = p; return this; },
        async first() {
          if (!/apartment_owner_link/i.test(sql)) return null;
          const [a, o] = /apartment_id\s*=\s*\?\s+AND\s+owner_id/i.test(sql) ? this.p : [this.p[1], this.p[0]];
          return pairs.some(([own, apt]) => own === o && apt === a) ? { 1: 1 } : null;
        },
      };
    },
  };
}
const ownerSess = (id) => ({ role: 'tenant', apartmentId: null, ownerId: id });

test('an owner can act for an apartment they own', async () => {
  assert.equal(await sessionCanActForApartment(linkDB([['own-1', 'apt-1']]), ownerSess('own-1'), 'apt-1'), true);
});

test('an owner holding two apartments reaches both and not a third', async () => {
  const db = linkDB([['own-1', 'apt-1'], ['own-1', 'apt-2'], ['own-2', 'apt-3']]);
  const sess = ownerSess('own-1');
  assert.equal(await sessionCanActForApartment(db, sess, 'apt-1'), true);
  assert.equal(await sessionCanActForApartment(db, sess, 'apt-2'), true);
  assert.equal(await sessionCanActForApartment(db, sess, 'apt-3'), false, 'apartment held by another owner');
  assert.equal(await sessionCanActForApartment(db, sess, 'apt-9'), false, 'unlinked apartment');
});

test('a tenant session is limited to its own apartment, and admin to all', async () => {
  const db = linkDB([['own-9', 'apt-9']]);
  assert.equal(await sessionCanActForApartment(db, { role: 'tenant', apartmentId: 'apt-1' }, 'apt-1'), true);
  assert.equal(await sessionCanActForApartment(db, { role: 'tenant', apartmentId: 'apt-1' }, 'apt-2'), false);
  assert.equal(await sessionCanActForApartment(db, { role: 'tenant', apartmentId: null }, 'apt-9'), false);
  assert.equal(await sessionCanActForApartment(db, { role: 'admin', apartmentId: null }, 'apt-7'), true);
  assert.equal(await sessionCanActForApartment(db, null, 'apt-1'), false);
});

test('a reset token and OAuth state minted during the bootstrap window are dead after the change', async () => {
  const db = realDB(); seedSentinel(db);
  db.sqlite.exec(`
    INSERT INTO password_reset_tokens (id, type, token_hash, expires_at) VALUES ('t1', 'admin', 'hash-1', '2999-01-01');
    INSERT INTO identity_oauth_state (state, purpose, scope) VALUES ('st-master', 'reset', 'master'), ('st-login', 'login', 'login');`);
  const { cookie } = await realLogin(db);
  assert.equal((await realChange(db, cookie, { kind: 'admin', newPassword: 'Hunter2!x' })).status, 200);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM password_reset_tokens').get().n, 0, 'token gone');
  assert.deepEqual(db.sqlite.prepare('SELECT state FROM identity_oauth_state').all().map((r) => r.state), ['st-login'], 'only master-scope state cleared');
  // And the redemption path itself refuses the old token.
  const { onRequestPost: resetPost } = await import('../functions/api/auth/reset-password.js');
  const res = await resetPost({
    request: new Request('https://x.test/api/auth/reset-password', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'whatever', newPassword: 'Evil-pass-1!' }) }),
    env: BOOT_ENV(db),
  });
  assert.ok(res.status >= 400, 'old token cannot be redeemed');
  assert.notEqual(db.sqlite.prepare('SELECT password_hash AS h FROM admin_auth').get().h, 'x');
});

test('a bootstrap change that loses the compare-and-swap is 409 and runs no cleanup', async () => {
  const db = realDB(); seedSentinel(db);
  const winner = await realLogin(db);
  const loser = await realLogin(db);
  db.sqlite.exec("INSERT OR REPLACE INTO admin_recovery (id, email) VALUES (1, 'x@y.z')");
  // The loser read the sentinel, then the winner commits first.
  const real = db.prepare.bind(db);
  let injected = false;
  db.prepare = (sql) => {
    const st = real(sql);
    if (!injected && /SELECT password_hash AS h, password_salt AS s, iterations AS i FROM admin_auth/.test(sql)) {
      const first = st.first.bind(st);
      st.first = async () => { const r = await first(); injected = true; db.sqlite.exec("UPDATE admin_auth SET password_hash = 'winner'"); return r; };
    }
    return st;
  };
  const res = await realChange(db, loser.cookie, { kind: 'admin', newPassword: 'Hunter2!x' });
  assert.equal(res.status, 409);
  assert.equal(db.sqlite.prepare('SELECT password_hash AS h FROM admin_auth').get().h, 'winner', 'the winner is not overwritten');
  assert.equal(db.sqlite.prepare('SELECT email FROM admin_recovery WHERE id = 1').get().email, 'x@y.z', 'no cleanup ran');
  assert.ok(sessionIds(db).length >= 2, 'no sessions evicted by the loser');
  void winner;
});

test('the bootstrap writes are one atomic batch: a failing statement rolls all of them back', async () => {
  const db = realDB(); seedSentinel(db);
  const a = await realLogin(db); const b = await realLogin(db);
  db.sqlite.exec("INSERT OR REPLACE INTO admin_recovery (id, email) VALUES (1, 'x@y.z')");
  db.sqlite.exec("CREATE TRIGGER boom BEFORE UPDATE ON admin_auth BEGIN SELECT RAISE(ABORT, 'boom'); END");
  await assert.rejects(() => realChange(db, a.cookie, { kind: 'admin', newPassword: 'Hunter2!x' }));
  assert.equal(db.sqlite.prepare('SELECT password_hash AS h FROM admin_auth').get().h, 'NEEDS_INIT');
  assert.equal(db.sqlite.prepare('SELECT email FROM admin_recovery WHERE id = 1').get().email, 'x@y.z', 'recovery clear rolled back');
  assert.equal(sessionIds(db).length, 2, 'eviction rolled back');
  void b;
});

// ---- identity-callback: kind === 'master' register branch (real SQL) ----
// The only route back to a changeable admin password after a break-glass:
// change-password's non-bootstrap path refuses unless admin_recovery.email is
// set. Network exchange is injected (3rd arg of handleCallback).
import { handleCallback } from '../functions/api/auth/identity-callback.js';

async function masterCallback(db, sessOpts, { purpose = 'register', seed } = {}) {
  if (seed) db.sqlite.exec(seed);
  const env = BOOT_ENV(db);
  const minted = await createSession(db, sessOpts, env, new Request('https://x.test/'));
  db.sqlite.exec(`INSERT INTO identity_oauth_state (state, purpose, scope, nonce) VALUES ('st1', '${purpose}', 'master', 'n1')`);
  const request = new Request('https://x.test/api/auth/identity-callback?code=c&state=st1', {
    headers: { cookie: `vaad_session=${minted.token}; vaad_oauth_nonce_st1=n1` },
  });
  let exchanged = 0;
  const res = await handleCallback({ request, env }, { passed: false }, async () => { exchanged++; return 'verified@example.com'; });
  return { res, exchanged, body: await res.text() };
}
const recoveryRows = (db) => db.sqlite.prepare('SELECT * FROM admin_recovery').all();
const deniedAudits = (db) => db.sqlite.prepare("SELECT * FROM audit_log WHERE event = 'identity_register_denied'").all();

test('master register: a real master admin writes admin_recovery and gets the 200 page', async () => {
  const db = realDB();
  const { res, exchanged, body } = await masterCallback(db, { role: 'admin', apartmentId: null, userLabel: 'מנהל', ownerId: null });
  assert.equal(exchanged, 1, 'injected exchange was used');
  assert.equal(res.status, 200);
  assert.match(body, /verified@example\.com/);
  const rows = recoveryRows(db);
  assert.equal(rows.length, 1, 'admin_recovery written');
  assert.equal(rows[0].email, 'verified@example.com');
  assert.ok(rows[0].verified_at, 'verified_at set');
  assert.equal(deniedAudits(db).length, 0);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'identity_registered' AND success = 1").get().n, 1);
});

test('master register: replace purpose also writes (and overwrites) admin_recovery', async () => {
  const db = realDB();
  db.sqlite.exec("INSERT INTO admin_recovery (id, email, verified_at, updated_at) VALUES (1, 'old@example.com', datetime('now'), datetime('now'))");
  const { res } = await masterCallback(db, { role: 'admin', userLabel: 'מנהל' }, { purpose: 'replace' });
  assert.equal(res.status, 200);
  assert.equal(recoveryRows(db)[0].email, 'verified@example.com');
});

for (const [name, sess, seed] of [
  ['owner-admin', { role: 'admin', apartmentId: null, ownerId: 'own-1', userKind: 'owner', userLabel: 'o' }, "INSERT INTO owners (id, name) VALUES ('own-1','O'); INSERT INTO owner_admins (owner_id) VALUES ('own-1')"],
  ['apartment-admin', { role: 'admin', apartmentId: 'apt-1', userLabel: 'a' }, "INSERT INTO apartments (id, number) VALUES ('apt-1','1'); INSERT INTO apartment_admins (apartment_id) VALUES ('apt-1')"],
  ['orphaned owner session (ownerId null, userKind owner)', { role: 'admin', apartmentId: null, ownerId: null, userKind: 'owner', userLabel: 'o' }],
]) {
  test(`master register: ${name} is refused with 403 + audit and writes nothing`, async () => {
    const db = realDB();
    const { res } = await masterCallback(db, sess, { seed });
    assert.equal(res.status, 403);
    assert.equal(recoveryRows(db).length, 0, 'no admin_recovery write');
    assert.equal(deniedAudits(db).length, 1, 'identity_register_denied logged');
    assert.match(deniedAudits(db)[0].meta, /scope_master_session_mismatch/);
  });
}

// ---- no default SESSION_SECRET ----
import { createSession as mkSession, loadSession as ldSession } from '../functions/lib/session.js';
import { onRequest as middleware } from '../functions/_middleware.js';
import { stashPassword } from '../functions/lib/password-stash.js';

test('createSession and loadSession refuse when SESSION_SECRET is missing (nothing is signed)', async () => {
  const db = bootDB();
  for (const env of [{ DB: db }, { DB: db, SESSION_SECRET: '' }]) {
    await assert.rejects(mkSession(db, { role: 'admin', userLabel: 'x' }, env, new Request('https://x.test/')), /SESSION_SECRET/);
    const req = new Request('https://x.test/', { headers: { cookie: 'vaad_session=anything.sig' } });
    await assert.rejects(ldSession(db, req, env), /SESSION_SECRET/);
  }
  await assert.rejects(stashPassword(db, { DB: db }, 'apt', 'a', 'pw'), /SESSION_SECRET/);
});

test('a login on an instance without SESSION_SECRET is a clean 500, no cookie, no stack', async () => {
  const db = bootDB();
  const res = await middleware({
    request: new Request('https://x.test/api/auth/login', { method: 'POST', body: '{}' }),
    env: { DB: db, INITIAL_ADMIN_PASSWORD: BOOT_INITIAL },
    next: () => onRequestPost({ request: new Request('https://x.test/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'admin', password: BOOT_INITIAL }) }), env: { DB: db, INITIAL_ADMIN_PASSWORD: BOOT_INITIAL } }),
  });
  assert.equal(res.status, 500);
  assert.ok(!res.headers.get('set-cookie'));
  const body = await res.json();
  assert.match(body.error, /SESSION_SECRET/);
  assert.ok(!/\bat \S+ \(|\.js:\d+/.test(JSON.stringify(body)), 'no stack trace');
});

test('middleware turns a thrown MissingSecretError (secret deleted mid-flight) into the same clean 500', async () => {
  const db = bootDB();
  const res = await middleware({
    request: new Request('https://x.test/api/anything'),
    env: { DB: db, SESSION_SECRET: 's' },
    next: () => mkSession(db, { role: 'admin', userLabel: 'x' }, { DB: db }, new Request('https://x.test/')),
  });
  assert.equal(res.status, 500);
  assert.match((await res.json()).error, /SESSION_SECRET/);
});

test('the published fallback constant exists nowhere under functions/ or demo/functions/', () => {
  const walk = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
  for (const root of ['functions', 'demo/functions']) {
    for (const f of walk(join(ROOT, root)).filter((p) => p.endsWith('.js'))) {
      assert.ok(!/dev-only-secret/.test(readFileSync(f, 'utf8')), `${f} has no fallback secret`);
    }
  }
});

test('i18n files name no password in either adminHint key, and login.js renders no admin hint', () => {
  for (const f of ['public/assets/js/i18n.js', 'demo/public/assets/js/i18n.js']) {
    const lines = readFileSync(join(ROOT, f), 'utf8').split('\n').filter((l) => /adminHint/.test(l));
    assert.ok(lines.length >= 2, `${f}: settings.password.adminHint present in both languages`);
    for (const l of lines) assert.ok(!/1234/.test(l), `${f}: ${l}`);
  }
  for (const f of ['public/assets/js/views/login.js', 'demo/public/assets/js/views/login.js']) {
    assert.ok(!/login\.adminHint/.test(readFileSync(join(ROOT, f), 'utf8')), `${f}: no empty hint element`);
  }
});
