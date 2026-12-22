// Guards that "reset the building" really resets it: every schema table is
// either wiped or explicitly preserved, the storage/email credentials in
// `settings` survive, and document blobs are deleted from their backend.
// No real storage is touched: deleteDocBlob is injected.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { encryptString } from '../functions/lib/crypto.js';
import { PRESERVED, PRESERVED_SETTINGS, resetBuilding, MAX_OBJECT_DELETES } from '../functions/api/admin/reset.js';

const __dir = dirname(fileURLToPath(import.meta.url));
const SCHEMA = readFileSync(join(__dir, '../schema.sql'), 'utf8');
const RESET  = readFileSync(join(__dir, '../functions/api/admin/reset.js'), 'utf8');

// NOTE the digit in the character class. Two real tables contain digits —
// `admin_2fa` and `document_d1_blobs` — and `[a-z_]+` silently truncates them
// to `admin_` and `document_d`, so the guard would check names that do not
// exist while never checking the two that do.
const schemaTables = [...SCHEMA.matchAll(/CREATE TABLE IF NOT EXISTS\s+([a-z0-9_]+)/g)].map(m => m[1]);
const wiped        = new Set([...RESET.matchAll(/DELETE FROM\s+([a-z0-9_]+)/g)].map(m => m[1]));

test('every schema table is either wiped by reset or explicitly preserved', () => {
  assert.ok(schemaTables.length > 60, `parsed ${schemaTables.length} tables — parser is wrong`);
  const unclassified = schemaTables.filter(t => !wiped.has(t) && !PRESERVED.has(t));
  assert.deepEqual(unclassified, [], 'classify these in reset.js: wipe them, or add to PRESERVED with a reason');
});

test('the preserved set is exactly the admin\'s own way back in', () => {
  assert.deepEqual([...PRESERVED].sort(), [
    'admin_2fa', 'admin_auth', 'admin_recovery', 'drive_config',
  ]);
});

// document_storage holds one row per document (its B2 object key), not config.
test('document_storage is wiped, not preserved', () => {
  assert.ok(wiped.has('document_storage'));
  assert.ok(!PRESERVED.has('document_storage'));
});

test('both digit-bearing table names survive the parser', () => {
  assert.ok(schemaTables.includes('admin_2fa'), 'regex truncated admin_2fa');
  assert.ok(schemaTables.includes('document_d1_blobs'), 'regex truncated document_d1_blobs');
});

test('preserved settings are exactly the twelve integration keys', () => {
  assert.deepEqual([...PRESERVED_SETTINGS].sort(), [
    'b2_application_key_enc', 'b2_application_key_iv', 'b2_bucket_name', 'b2_endpoint',
    'b2_key_id_enc', 'b2_key_id_iv', 'building_name', 'resend_api_key_enc',
    'resend_api_key_iv', 'storage_provider', 'tickets_admin_email', 'tickets_email_status',
  ]);
});

function fakeDb(docs, { failEnumeration = false, storage = 'b2' } = {}) {
  const log = { batches: [], events: [] };
  const stmt = (sql) => ({
    sql,
    bind() { return this; },
    async all() {
      if (failEnumeration) throw new Error('d1 down');
      return { results: docs.map(id => ({ id, storage, r2Key: 'k-' + id })) };
    },
  });
  return { log, prepare: stmt, batch: async (list) => { log.batches.push(list.map(s => s.sql)); log.events.push('batch'); return []; } };
}

// Assertions are made OUTSIDE the injected callback: resetBuilding swallows
// callback errors by design, so an assert thrown inside would be eaten.
test('objects are deleted once each, strictly AFTER the database wipe and audit', async () => {
  const db = fakeDb(['d1', 'd2', 'd3']);
  const seen = [];
  const res = await resetBuilding(db, {}, {
    b2Ready: async () => true,
    audit: async () => { db.log.events.push('audit'); },
    deleteObj: async (_e, ref) => { seen.push({ id: ref.id, events: [...db.log.events] }); },
  });
  assert.deepEqual(seen.map(x => x.id), ['d1', 'd2', 'd3']);
  for (const x of seen) assert.deepEqual(x.events, ['batch', 'audit']);
  assert.equal(db.log.batches.length, 1);
  assert.deepEqual([res.total, res.deleted, res.failed, res.remaining], [3, 3, 0, 0]);
  assert.equal(res.message, null);
});

test('a throwing deleter does not stop the wipe and is counted', async () => {
  const db = fakeDb(['d1', 'd2']);
  const res = await resetBuilding(db, {}, { b2Ready: async () => true, deleteObj: async () => { throw new Error('b2 down'); } });
  assert.equal(db.log.batches.length, 1);
  assert.ok(db.log.batches[0].some(s => /DELETE FROM user_password_secrets/.test(s)));
  assert.deepEqual([res.deleted, res.failed, res.remaining], [0, 2, 2]);
});

test('a throwing audit does not skip object cleanup', async () => {
  const db = fakeDb(['d1']);
  const res = await resetBuilding(db, {}, { b2Ready: async () => true, audit: async () => { throw new Error('x'); }, deleteObj: async () => {} });
  assert.equal(res.deleted, 1);
});

test('failed enumeration is surfaced, and the wipe still runs', async () => {
  const db = fakeDb(['d1'], { failEnumeration: true });
  const res = await resetBuilding(db, {}, { b2Ready: async () => true, deleteObj: async () => { throw new Error('unreachable'); } });
  assert.equal(res.enumerationFailed, true);
  assert.match(res.message, /empty the storage bucket/);
  assert.equal(db.log.batches.length, 1);
});

test('object deletions are capped to stay under the subrequest limit; the rest are reported', async () => {
  const ids = Array.from({ length: MAX_OBJECT_DELETES + 30 }, (_, i) => 'd' + i);
  const db = fakeDb(ids);
  let n = 0;
  const res = await resetBuilding(db, {}, { b2Ready: async () => true, deleteObj: async () => { n++; } });
  assert.equal(n, MAX_OBJECT_DELETES);
  assert.equal(res.notAttempted, 30);
  assert.equal(res.remaining, 30);
  assert.match(res.message, /30 stored object\(s\) remain.*bucket/);
});

test('the demo schema defines the same tables as the main schema', () => {
  const demo = readFileSync(join(__dir, '../demo/schema.sql'), 'utf8');
  const demoTables = [...demo.matchAll(/CREATE TABLE IF NOT EXISTS\s+([a-z0-9_]+)/g)].map(m => m[1]);
  assert.deepEqual([...demoTables].sort(), [...schemaTables].sort());
});

test('non-loop providers are skipped, never counted as deleted, and do not use up the cap', async () => {
  const drive = fakeDb(Array.from({ length: 30 }, (_, i) => 'x' + i), { storage: 'drive' });
  let n = 0;
  const r1 = await resetBuilding(drive, {}, { b2Ready: async () => true, deleteObj: async () => { n++; } });
  assert.equal(n, 0);
  assert.deepEqual([r1.total, r1.deleted, r1.skipped, r1.remaining], [30, 0, 30, 0]);

  // mixed: drive refs ahead of b2 refs must not eat the cap
  const mixed = { ...fakeDb([]), prepare: () => ({ bind() { return this; }, async all() {
    const rows = [];
    for (let i = 0; i < 30; i++) rows.push({ id: 'dr' + i, storage: 'drive', r2Key: null });
    for (let i = 0; i < MAX_OBJECT_DELETES; i++) rows.push({ id: 'b' + i, storage: 'b2', r2Key: 'f|n' });
    return { results: rows };
  } }), batch: async () => [] };
  const r2 = await resetBuilding(mixed, {}, { b2Ready: async () => true, deleteObj: async () => {} });
  assert.deepEqual([r2.deleted, r2.skipped, r2.notAttempted], [MAX_OBJECT_DELETES, 30, 0]);
});

test('the real deleter throws (is counted failed) on a bad marker, unavailable creds, or unknown provider', async () => {
  const db = fakeDb(['d1']);
  // no deleteObj injected: use the real one; nothing here reaches a network
  // because every case throws before b2Delete/r2Delete is called.
  for (const row of [
    { storage: 'b2', r2Key: 'no-pipe' },
    { storage: 'b2', r2Key: 'fileid|' },
    { storage: 'r2', r2Key: '' },
  ]) {
    const d = { ...db, prepare: () => ({ bind() { return this; }, async all() { return { results: [{ id: 'z', ...row }] }; } }), batch: async () => [] };
    const res = await resetBuilding(d, {}, { b2Ready: async () => true });
    assert.deepEqual([res.deleted, res.failed], [0, 1], JSON.stringify(row));
  }
  const noCreds = { ...db, prepare: () => ({ bind() { return this; }, async all() { return { results: [{ id: 'z', storage: 'b2', r2Key: 'f|n' }] }; }, async first() { return null; } }), batch: async () => [] };
  const res = await resetBuilding(noCreds, {}, {});
  assert.deepEqual([res.deleted, res.failed], [0, 1]);
});

test('B2 availability is checked once, not per object; if unavailable no B2 delete is attempted', async () => {
  const db = fakeDb(['a', 'b', 'c']);
  let checks = 0, calls = 0;
  const res = await resetBuilding(db, {}, { b2Ready: async () => { checks++; return false; }, deleteObj: async () => { calls++; } });
  assert.equal(checks, 1);
  assert.equal(calls, 0);
  assert.deepEqual([res.deleted, res.failed, res.remaining], [0, 3, 3]);
  assert.match(res.message, /B2 credentials were unavailable/);
  const db2 = fakeDb(['a', 'b', 'c']);
  checks = 0;
  await resetBuilding(db2, {}, { b2Ready: async () => { checks++; return true; }, deleteObj: async () => {} });
  assert.equal(checks, 1);
});

test('an unknown provider is failed, not skipped', async () => {
  const db = fakeDb(['a'], { storage: 'mystery' });
  const res = await resetBuilding(db, {}, { b2Ready: async () => true, deleteObj: async () => { throw new Error('nope'); } });
  assert.deepEqual([res.skipped, res.failed, res.deleted], [0, 1, 0]);
  const dbD1 = fakeDb(['a'], { storage: 'd1' });
  assert.equal((await resetBuilding(dbD1, {}, { b2Ready: async () => true })).skipped, 1);
});

// COST test. Everything above injects deleteObj, so it never sees real
// subrequest cost. This one runs the REAL deleter and the REAL b2.js against
// a counting D1 stub and a stubbed fetch, and counts every D1 call and every
// fetch resetBuilding makes at the cap. The handler's own extra calls (session
// read/touch/secret, second audit) are added from the documented budget.
test('real cost at the cap: resetBuilding stays inside the 50-subrequest budget', async () => {
  const secret = 'reset-cost-secret';
  const keyId = await encryptString('cost-key-' + Math.random(), secret);
  const appKey = await encryptString('cost-app-key', secret);
  const settings = {
    b2_key_id_enc: keyId.ciphertext, b2_key_id_iv: keyId.iv,
    b2_application_key_enc: appKey.ciphertext, b2_application_key_iv: appKey.iv,
    b2_bucket_name: 'vaad-docs', b2_endpoint: '',
  };
  let d1 = 0;
  const refs = Array.from({ length: MAX_OBJECT_DELETES + 30 }, (_, i) => ({ id: 'd' + i, storage: 'b2', r2Key: `fid${i}|docs/${i}.pdf` }));
  const db = {
    prepare(sql) {
      return {
        bind() { return this; },
        async all() {
          d1++;
          if (/FROM documents/.test(sql)) return { results: refs };
          return { results: Object.entries(settings).map(([key, value]) => ({ key, value })) };
        },
      };
    },
    async batch() { d1++; return []; },
  };
  let fetches = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    fetches++;
    if (String(url).includes('b2_authorize_account')) {
      return new Response(JSON.stringify({ accountId: 'a', authorizationToken: 't',
        apiInfo: { storageApi: { apiUrl: 'https://api.test', bucketId: 'b', bucketName: 'vaad-docs' } } }));
    }
    return new Response('{}', { status: 200 });
  };
  let res, auditCalls = 0;
  try {
    res = await resetBuilding(db, { DB: db, SESSION_SECRET: secret }, { audit: async () => { auditCalls++; } });
  } finally { globalThis.fetch = real; }
  assert.equal(res.deleted, MAX_OBJECT_DELETES);
  assert.equal(res.failed, 0);
  // enumeration 1 + batch 1 + availability 1 + 18 x (settings read 1) = D1 calls
  assert.equal(d1, 1 + 1 + 1 + MAX_OBJECT_DELETES);
  // 1 authorize (then cached) + 1 delete per object
  assert.equal(fetches, 1 + MAX_OBJECT_DELETES);
  // + first audit (via the audit callback, counted here), + requireAdmin (3)
  // + second audit (1) from the handler. Must leave the Drive cleanup room.
  const total = d1 + fetches + auditCalls + 3 + 1;
  assert.ok(total <= 45, `${total} subrequests at the cap`);
});
