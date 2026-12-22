import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { apartmentScope, sessionCanActForApartment } from '../functions/lib/guard.js';

// The JS predicate (single-apartment checks) and the SQL fragment (list
// scoping) express one rule. This pins them together over real SQLite so a
// session can never list what it cannot fetch, or fetch what it cannot list.
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(`CREATE TABLE apartment_owner_link (apartment_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL);
CREATE TABLE receipts (id TEXT, apartment_id TEXT);
INSERT INTO apartment_owner_link VALUES ('apt-1','own-1'),('apt-2','own-1'),('apt-3','own-2');
INSERT INTO receipts VALUES ('r1','apt-1'),('r2','apt-2'),('r3','apt-3'),('r4','apt-4');`);

// D1-shaped adapter over node:sqlite.
const db = {
  prepare(sql) {
    const st = sqlite.prepare(sql);
    return { bind(...p) { return { async first() { return st.get(...p) ?? null; } }; } };
  },
};

const sessions = {
  'master admin': { role: 'admin', apartmentId: null },
  'apartment-admin': { role: 'admin', apartmentId: 'apt-1' },
  'tenant, matching': { role: 'tenant', apartmentId: 'apt-3' },
  'tenant, non-matching': { role: 'tenant', apartmentId: 'apt-9' },
  'owner of one': { role: 'tenant', apartmentId: null, ownerId: 'own-2' },
  'owner of two': { role: 'tenant', apartmentId: null, ownerId: 'own-1' },
  'owner of none': { role: 'tenant', apartmentId: null, ownerId: 'own-none' },
  'no ids': { role: 'tenant', apartmentId: null },
};
// apt-1..3 are linked, apt-4 exists unlinked, apt-nope has no row anywhere.
const aptIds = ['apt-1', 'apt-2', 'apt-3', 'apt-4', 'apt-nope'];

for (const [label, sess] of Object.entries(sessions)) {
  for (const apt of aptIds) {
    test(`JS and SQL agree: ${label} / ${apt}`, async () => {
      const exists = !!sqlite.prepare('SELECT 1 FROM receipts WHERE apartment_id = ?').get(apt);
      const sc = apartmentScope(sess);
      const sql = 'SELECT id FROM receipts WHERE apartment_id = ?' + (sc ? ' AND ' + sc.sql : '');
      const listed = sqlite.prepare(sql).all(apt, ...(sc ? sc.params : [])).length > 0;
      // A nonexistent apartment has no row for SQL to return, so compare
      // "may act" only where the apartment exists.
      const canAct = (await sessionCanActForApartment(db, sess, apt)) && exists;
      assert.equal(listed, canAct);
    });
  }
}
