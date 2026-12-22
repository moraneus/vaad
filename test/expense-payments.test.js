// Unit tests for the expense-payments API handlers.
// Run with: npm test
//
// A tiny fake D1 binding records every statement so the tests can assert on
// the SQL and the bound values, and answers the session lookup with a forged
// admin row so the real guard runs unmodified. Also guards that the public
// and demo copies of the module stay byte-identical.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { onRequestPut } from '../functions/api/expense-payments.js';
import { signToken } from '../functions/lib/crypto.js';

const __dir = dirname(fileURLToPath(import.meta.url));

const SECRET = 'test-secret';
const SID = 's-test';

// Minimal D1 stand-in: every prepare()/bind() pair lands in `statements`.
// The sessions SELECT gets an admin row back; everything else is inert.
function fakeDB() {
  const statements = [];
  const adminSession = {
    id: SID, role: 'admin', apartmentId: null, userLabel: 'tester',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    userKind: 'tenant', ownerId: null,
  };
  return {
    statements,
    prepare(sql) {
      const entry = { sql, params: [] };
      statements.push(entry);
      return {
        bind(...params) { entry.params = params; return this; },
        async run() { return { success: true }; },
        async first() { return /FROM sessions s/i.test(sql) ? adminSession : null; },
        async all() { return { results: [] }; },
      };
    },
  };
}

async function adminCookie() {
  const token = await signToken(JSON.stringify({ sid: SID, exp: new Date(Date.now() + 3600_000).toISOString() }), SECRET);
  return `vaad_session=${token}`;
}

async function putRequest(id, body) {
  return new Request(`https://x.test/api/expense-payments?id=${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie: await adminCookie() },
    body: JSON.stringify(body),
  });
}

// Find the UPDATE against expense_payments among the recorded statements.
function updateStatement(db) {
  return db.statements.find(s => /^\s*UPDATE\s+expense_payments/i.test(s.sql));
}

async function runPut(body) {
  const db = fakeDB();
  const res = await onRequestPut({
    request: await putRequest('epay-1', body),
    env: { DB: db, SESSION_SECRET: SECRET },
  });
  return { db, res };
}

test('the forged admin session is accepted (guard sanity check)', async () => {
  const { res } = await runPut({ amount: 780, year: 2026, month: 4, paidOn: '2026-05-09' });
  assert.notEqual(res.status, 401, 'session should load');
  assert.notEqual(res.status, 403, 'session should be admin');
});

test('editing a payment persists the new year and month', async () => {
  const { db } = await runPut({
    expenseId: 'exp-1', year: 2026, month: 4,
    amount: 780, paidOn: '2026-05-09', method: 'bank', notes: 'ניקיון אפריל',
  });

  const stmt = updateStatement(db);
  assert.ok(stmt, 'an UPDATE against expense_payments should run');
  assert.match(stmt.sql, /\byear\s*=\s*\?/, 'UPDATE must set year');
  assert.match(stmt.sql, /\bmonth\s*=\s*\?/, 'UPDATE must set month');
  assert.ok(stmt.params.includes(2026), 'the new year must be bound');
  assert.ok(stmt.params.includes(4), 'the new month must be bound');
});

test('an out-of-range month is rejected rather than written', async () => {
  const { db, res } = await runPut({ year: 2026, month: 13, amount: 780, paidOn: '2026-05-09' });
  assert.equal(res.status, 400);
  assert.equal(updateStatement(db), undefined, 'nothing should be written');
});

test('a payment edit that omits year/month keeps the stored period', async () => {
  const { db, res } = await runPut({ amount: 700, paidOn: '2026-06-01', method: 'bank' });
  assert.equal(res.status, 200);
  const stmt = updateStatement(db);
  assert.ok(stmt, 'the amount edit should still run');
  assert.ok(!/\byear\s*=\s*\?/.test(stmt.sql), 'year must be left alone when not supplied');
  assert.ok(!/\bmonth\s*=\s*\?/.test(stmt.sql), 'month must be left alone when not supplied');
});

test('the frozen-only fast path still skips the column update', async () => {
  const { db } = await runPut({ frozen: true });
  assert.equal(updateStatement(db), undefined, 'freeze toggle must not touch expense_payments');
  assert.ok(
    db.statements.some(s => /expense_payment_frozen/i.test(s.sql)),
    'freeze toggle writes to the parallel table',
  );
});

test('demo copy of the handler stays byte-identical', () => {
  const pub = readFileSync(join(__dir, '../functions/api/expense-payments.js'), 'utf8');
  const demo = readFileSync(join(__dir, '../demo/functions/api/expense-payments.js'), 'utf8');
  assert.equal(pub, demo, 'demo copy has drifted — re-copy it');
});
