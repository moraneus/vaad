import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { apartmentScope } from '../functions/lib/guard.js';

// Real SQLite, so the actual subquery is executed.
const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE apartment_owner_link (apartment_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL);
CREATE TABLE receipts (id TEXT, apartment_id TEXT);
INSERT INTO apartment_owner_link VALUES ('apt-1','own-1'),('apt-2','own-1'),('apt-3','own-2');
INSERT INTO receipts VALUES ('r1','apt-1'),('r2','apt-2'),('r3','apt-3'),('r4','apt-4');`);

function list(sess) {
  const sc = apartmentScope(sess);
  const sql = 'SELECT id FROM receipts ' + (sc ? 'WHERE ' + sc.sql : '') + ' ORDER BY id';
  return db.prepare(sql).all(...(sc ? sc.params : [])).map((x) => x.id);
}

test('owner with two apartments sees both, none of a third', () => {
  assert.deepEqual(list({ role: 'tenant', apartmentId: null, ownerId: 'own-1' }), ['r1', 'r2']);
});
test('tenant session sees only its own apartment', () => {
  assert.deepEqual(list({ role: 'tenant', apartmentId: 'apt-3', ownerId: null }), ['r3']);
});
test('admin sees everything', () => {
  assert.deepEqual(list({ role: 'admin', apartmentId: null }), ['r1', 'r2', 'r3', 'r4']);
});
test('owner with no linked apartments, or no ids at all, sees nothing', () => {
  assert.deepEqual(list({ role: 'tenant', apartmentId: null, ownerId: 'own-none' }), []);
  assert.deepEqual(list({ role: 'tenant', apartmentId: null, ownerId: null }), []);
  assert.deepEqual(list({ role: 'tenant' }), []);
});
