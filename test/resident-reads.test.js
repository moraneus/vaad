// What a resident's session may read, beyond documents. Run with: npm test
//
// The guard decides WHO may call an endpoint; these tests pin WHAT comes back.
// They run the real handlers over the real schema.sql so the SQL is exercised.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { signToken } from '../functions/lib/crypto.js';

const SECRET = 'test-secret';
const MARK = 'PRIVATE-MARKER';
const load = (tree, rel) => import(new URL(`../${tree}functions/api/${rel}.js`, import.meta.url).href);

function makeEnv(tree) {
  const db = new DatabaseSync(':memory:');
  // schema.sql reads one table before creating it, so a fresh database needs a
  // tolerant, statement-by-statement double pass.
  const sql = readFileSync(new URL(`../${tree}schema.sql`, import.meta.url), 'utf8').replace(/--.*$/gm, '');
  for (let pass = 0; pass < 2; pass += 1) {
    for (const st of sql.split(';')) { try { if (st.trim()) db.exec(st); } catch { /* next pass */ } }
  }
  db.exec('PRAGMA foreign_keys = OFF'); // after schema.sql, which turns them on
  db.exec(`
    INSERT INTO contacts (id, company, name, role, phone, email, notes)
      VALUES ('c1', 'Acme', 'Dana', '${MARK}', '03-1', '${MARK}', '${MARK}');
    INSERT INTO contact_phones (id, contact_id, phone, label, sort_order) VALUES ('p1', 'c1', '${MARK}', 'x', 0);
    INSERT INTO contact_bank_details (contact_id, bank_name, branch_number, account_number, beneficiary)
      VALUES ('c1', '${MARK}', '1', '${MARK}', '${MARK}');
    INSERT INTO reminders (id, title, note, due_date, lead_days) VALUES ('r1', 'T', '${MARK}', '2026-01-01', 1);
    INSERT INTO apartment_adjustments (id, apartment_id, kind, amount, effective_date, notes)
      VALUES ('a1', 'apt-1', 'charge', 5, '2026-01-01', '${MARK}');
    INSERT INTO apartment_monthly_fee_overrides (apartment_id, year, month, amount, notes) VALUES ('apt-1', 2026, 1, 5, '${MARK}');
    INSERT INTO infrastructure_demands (id, expense_id, apartment_id, amount, notes) VALUES ('d1', 'e1', 'apt-1', 5, '${MARK}');
    INSERT OR REPLACE INTO settings (key, value) VALUES ('tickets_admin_email', '${MARK}'), ('bank_name', 'Leumi');
  `);
  return db;
}

async function get(tree, rel, role) {
  const db = makeEnv(tree);
  const session = {
    id: 's1', role, userKind: role === 'admin' ? 'admin' : 'tenant', ownerId: null,
    apartmentId: role === 'admin' ? null : 'apt-1', userLabel: 'x',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
  const DB = {
    prepare(sql) {
      let args = [];
      const isSession = /FROM sessions s/i.test(sql);
      return {
        bind(...a) { args = a; return this; },
        async first() { return isSession ? session : (db.prepare(sql).get(...args) ?? null); },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async run() { db.prepare(sql).run(...args); return { success: true }; },
      };
    },
  };
  const token = await signToken(JSON.stringify({ sid: 's1', exp: session.expiresAt }), SECRET);
  const res = await (await load(tree, rel)).onRequestGet({
    request: new Request('https://x.test/api/' + rel, { headers: { cookie: 'vaad_session=' + token } }),
    env: { DB, SESSION_SECRET: SECRET },
  });
  return { status: res.status, text: await res.text() };
}

for (const tree of ['', 'demo/']) {
  const name = tree || 'main/';

  test(`${name} residents cannot read reminders or storage status; admins can`, async () => {
    for (const rel of ['reminders', 'storage/status']) {
      const res = await get(tree, rel, 'tenant');
      assert.equal(res.status, 403, rel);
      assert.doesNotMatch(res.text, new RegExp(MARK));
      assert.equal((await get(tree, rel, 'admin')).status, 200, rel);
    }
  });

  for (const rel of ['contacts', 'apartment-adjustments', 'apartment-fee-overrides', 'infrastructure-demands', 'settings']) {
    test(`${name} ${rel}: residents get the rows without private fields, admins get everything`, async () => {
      const tenant = await get(tree, rel, 'tenant');
      assert.equal(tenant.status, 200);
      assert.doesNotMatch(tenant.text, new RegExp(MARK), `${rel} leaks a private field to residents`);
      const admin = await get(tree, rel, 'admin');
      assert.equal(admin.status, 200);
      assert.match(admin.text, new RegExp(MARK), 'the fixture really holds the private value');
    });
  }

  test(`${name} residents keep what their screens render`, async () => {
    assert.deepEqual(JSON.parse((await get(tree, 'contacts', 'tenant')).text).contacts,
      [{ id: 'c1', company: 'Acme', name: 'Dana', phone: '03-1' }]);
    assert.equal(JSON.parse((await get(tree, 'settings', 'tenant')).text).bankName, 'Leumi');
    assert.equal(JSON.parse((await get(tree, 'apartment-adjustments', 'tenant')).text).adjustments[0].amount, 5);
  });
}
