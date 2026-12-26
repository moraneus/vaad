// Unit tests for the committee log ("יומן ועד") pure date/scope rules.
// Run with: npm test
//
// Plain data in, plain data out — no database, no DOM. Also guards that the
// public and demo copies of the module stay byte-identical.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  itemYear,
  doneInPeriod,
  plannedForYear,
  reportItems,
  publishedOnly,
  entryDate,
  nearestPayment,
  resolveExpenseLink, draftFromExpense, doneDateFor,
} from '../public/assets/js/committee-log.js';
import * as api from '../functions/api/committee-log.js';
import { signToken } from '../functions/lib/crypto.js';

const __dir = dirname(fileURLToPath(import.meta.url));

const ITEMS = [
  { id: 'a', title: 'ניקוי מאגר מים', status: 'done', done_on: '2026-03-14', include_in_report: 1 },
  { id: 'b', title: 'החלפת נורה בלובי', status: 'done', done_on: '2025-11-02', include_in_report: 0 },
  { id: 'c', title: 'צביעת חדר מדרגות', status: 'todo', target_date: '2026-09-01', include_in_report: 1 },
  { id: 'd', title: 'בדיקת מעלית', status: 'todo', target_date: null, include_in_report: 1 },
];

test('a done item belongs to the year it was completed', () => {
  assert.equal(itemYear(ITEMS[0]), 2026);
  assert.equal(itemYear(ITEMS[1]), 2025);
});

test('a todo belongs to its target year, and an undated todo to no year', () => {
  assert.equal(itemYear(ITEMS[2]), 2026);
  assert.equal(itemYear(ITEMS[3]), null);
});

test('an undated todo is planned in every year', () => {
  for (const y of [2025, 2026, 2027]) {
    assert.ok(plannedForYear(ITEMS, y).some(i => i.id === 'd'), `year ${y}`);
  }
});

test('plannedForYear excludes done items and other years', () => {
  const got = plannedForYear(ITEMS, 2026).map(i => i.id).sort();
  assert.deepEqual(got, ['c', 'd']);
  assert.deepEqual(plannedForYear(ITEMS, 2025).map(i => i.id), ['d']);
});

test('doneInPeriod narrows by year, then by month, then by range', () => {
  assert.deepEqual(doneInPeriod(ITEMS, { year: 2026 }).map(i => i.id), ['a']);
  assert.deepEqual(doneInPeriod(ITEMS, { year: 2026, month: 3 }).map(i => i.id), ['a']);
  assert.deepEqual(doneInPeriod(ITEMS, { year: 2026, month: 4 }).map(i => i.id), []);
  assert.deepEqual(doneInPeriod(ITEMS, { from: '2025-01-01', to: '2026-12-31' }).map(i => i.id).sort(), ['a', 'b']);
});

test('from/to take precedence over year/month, and bounds are inclusive', () => {
  assert.deepEqual(doneInPeriod(ITEMS, { year: 2020, from: '2026-03-14', to: '2026-03-14' }).map(i => i.id), ['a']);
});

test('the monthly scope never returns planned items', () => {
  const r = reportItems(ITEMS, { kind: 'month', year: 2026, month: 3 });
  assert.deepEqual(r.done.map(i => i.id), ['a']);
  assert.deepEqual(r.planned, [], 'monthly must carry no planned work');
});

test('the yearly scope carries both halves', () => {
  const r = reportItems(ITEMS, { kind: 'year', year: 2026 });
  assert.deepEqual(r.done.map(i => i.id), ['a']);
  assert.deepEqual(r.planned.map(i => i.id).sort(), ['c', 'd']);
});

test('the range scope carries done work in range, and open work', () => {
  const r = reportItems(ITEMS, { kind: 'range', from: '2025-01-01', to: '2026-12-31' });
  assert.deepEqual(r.done.map(i => i.id).sort(), ['a', 'b']);
  assert.deepEqual(r.planned.map(i => i.id).sort(), ['c', 'd']);
});

test('range planned is by year rule: a todo after the range end, same year, is still planned', () => {
  const r = reportItems(ITEMS, { kind: 'range', from: '2026-01-01', to: '2026-06-30' });
  assert.ok(r.planned.some(i => i.id === 'c'), 'todo targeted 2026-09-01 must appear in a Jan-Jun 2026 report');
  assert.deepEqual(r.done.map(i => i.id), ['a'], 'done stays bounded by the window');
});

test('range planned spans years, undated once, in input order', () => {
  const r = reportItems(ITEMS, { kind: 'range', from: '2025-06-01', to: '2027-01-31' });
  assert.deepEqual(r.planned.map(i => i.id), ['c', 'd'], 'undated d appears once despite three years');
});

test('a malformed monthly scope fails closed instead of widening to the year', () => {
  for (const month of [undefined, null, 0, 13, '3', NaN]) {
    assert.deepEqual(reportItems(ITEMS, { kind: 'month', year: 2026, month }), { done: [], planned: [] }, String(month));
  }
});

test('range bounds are normalised: datetimes work, malformed bounds match nothing', () => {
  assert.deepEqual(doneInPeriod(ITEMS, { from: '2026-03-14T00:00:00Z', to: '2026-03-14T23:59:59Z' }).map(i => i.id), ['a']);
  assert.deepEqual(doneInPeriod(ITEMS, { from: '2026-3-1', to: '2026-12-31' }), []);
  assert.deepEqual(reportItems(ITEMS, { kind: 'range', from: 'x', to: '2026-12-31' }), { done: [], planned: [] });
});

test('publishedOnly keeps only flagged items', () => {
  assert.deepEqual(publishedOnly(ITEMS).map(i => i.id), ['a', 'c', 'd']);
});

test('malformed and empty input is inert, never throwing', () => {
  for (const bad of [null, undefined, []]) {
    assert.deepEqual(plannedForYear(bad, 2026), []);
    assert.deepEqual(doneInPeriod(bad, { year: 2026 }), []);
    assert.deepEqual(publishedOnly(bad), []);
    assert.deepEqual(reportItems(bad, { kind: 'year', year: 2026 }), { done: [], planned: [] });
  }
  assert.equal(itemYear(null), null);
  assert.equal(itemYear({ status: 'done', done_on: 'not-a-date' }), null);
  assert.deepEqual(reportItems(ITEMS, null), { done: [], planned: [] });
  assert.deepEqual(doneInPeriod(ITEMS, null), []);
});

test('accepts the API camelCase shape as well as raw DB columns, for every field', () => {
  assert.equal(itemYear({ status: 'done', doneOn: '2026-03-14' }), 2026);
  assert.equal(itemYear({ status: 'todo', targetDate: '2027-01-01' }), 2027);
  const api = [
    { id: 'a', status: 'done', doneOn: '2026-03-14', includeInReport: true },
    { id: 'c', status: 'todo', targetDate: '2026-09-01', includeInReport: false },
    { id: 'd', status: 'todo', targetDate: null, includeInReport: true },
  ];
  assert.deepEqual(doneInPeriod(api, { year: 2026, month: 3 }).map(i => i.id), ['a']);
  assert.deepEqual(doneInPeriod(api, { from: '2026-03-01', to: '2026-03-31' }).map(i => i.id), ['a']);
  assert.deepEqual(plannedForYear(api, 2026).map(i => i.id).sort(), ['c', 'd']);
  assert.deepEqual(publishedOnly(api).map(i => i.id), ['a', 'd']);
});

test('dates are read from the string, not through Date() — timezone proof', () => {
  // new Date('2026-01-01') is UTC midnight; read back west of UTC it becomes
  // 2025-12-31 and would cross a year boundary. TZ is fixed at process start,
  // so run the checks in a child process with a negative UTC offset.
  const modUrl = new URL('../public/assets/js/committee-log.js', import.meta.url).href;
  const script = `
    import { itemYear, doneInPeriod } from ${JSON.stringify(modUrl)};
    const jan1 = { status: 'done', done_on: '2026-01-01' };
    const out = {
      offset: new Date(2026, 0, 1).getTimezoneOffset(),
      jan1: itemYear(jan1),
      dec31: itemYear({ status: 'done', done_on: '2026-12-31' }),
      todoZ: itemYear({ status: 'todo', target_date: '2026-01-01T00:00:00Z' }),
      inJan: doneInPeriod([jan1], { year: 2026, month: 1 }).length,
      inDec2025: doneInPeriod([jan1], { year: 2025, month: 12 }).length,
    };
    console.log(JSON.stringify(out));
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'America/Los_Angeles' },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.ok(out.offset > 0, 'child must really be west of UTC');
  assert.deepEqual(
    { jan1: out.jan1, dec31: out.dec31, todoZ: out.todoZ, inJan: out.inJan, inDec2025: out.inDec2025 },
    { jan1: 2026, dec31: 2026, todoZ: 2026, inJan: 1, inDec2025: 0 },
  );
});

test('public and demo copies of committee-log.js are identical', () => {
  const pub = readFileSync(join(__dir, '../public/assets/js/committee-log.js'), 'utf8');
  const demo = readFileSync(join(__dir, '../demo/public/assets/js/committee-log.js'), 'utf8');
  assert.equal(pub, demo, 'demo copy has drifted — re-copy it');
});

// ---------------------------------------------------------------------------
// API handler tests. A fake D1 records every statement; the sessions lookup is
// answered with a forged row of the requested role so the real guard runs.
// ---------------------------------------------------------------------------

const SECRET = 'test-secret';
const SID = 's-test';

// `opts.expenses` lists the expense ids the fake database knows about (the
// POST/PUT existence check reads them). `opts.noExpenseIdColumn` simulates a
// database where the one-time `ALTER TABLE ... ADD COLUMN expense_id` has not
// been applied: every statement naming the column fails, exactly as D1 would.
function fakeDB(role, rows = [], opts = {}) {
  const statements = [];
  const session = {
    id: SID, role, apartmentId: role === 'tenant' ? 'apt-1' : null, userLabel: 'tester',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    userKind: 'tenant', ownerId: null,
  };
  const unmigrated = (sql) => opts.noExpenseIdColumn && /expense_id/i.test(sql);
  return {
    statements,
    prepare(sql) {
      const entry = { sql, params: [] };
      statements.push(entry);
      const boom = () => { throw new Error('D1_ERROR: no such column: expense_id'); };
      return {
        bind(...params) { entry.params = params; return this; },
        async run() { if (unmigrated(sql)) boom(); return { success: true }; },
        async first() {
          if (unmigrated(sql)) boom();
          if (/FROM sessions s/i.test(sql)) return session;
          if (/FROM expenses/i.test(sql)) {
            return (opts.expenses || []).includes(entry.params[0]) ? { id: entry.params[0] } : null;
          }
          if (/FROM committee_log/i.test(sql)) return rows[0] || null;
          return null;
        },
        async all() { if (unmigrated(sql)) boom(); return { results: rows }; },
      };
    },
  };
}

async function cookieFor() {
  const token = await signToken(JSON.stringify({ sid: SID, exp: new Date(Date.now() + 3600_000).toISOString() }), SECRET);
  return 'vaad_session=' + token;
}

async function call(role, method, { id, body, rows, ...opts } = {}) {
  const db = fakeDB(role, rows, opts);
  const handler = api[{ GET: 'onRequestGet', POST: 'onRequestPost', PUT: 'onRequestPut', DELETE: 'onRequestDelete' }[method]];
  assert.equal(typeof handler, 'function', method + ' handler exists');
  const res = await handler({
    request: new Request('https://x.test/api/committee-log' + (id ? '?id=' + id : ''), {
      method,
      headers: { 'content-type': 'application/json', cookie: await cookieFor() },
      body: body ? JSON.stringify(body) : undefined,
    }),
    env: { DB: db, SESSION_SECRET: SECRET },
  });
  return { db, res };
}

// Data writes only: audit_log inserts are excluded.
const clogWrites = (db) => db.statements.filter(s => /^\s*(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+committee_log/i.test(s.sql));

test('rejects a status of done with no completion date', async () => {
  const { db, res } = await call('admin', 'POST', { body: { title: 'Fix roof', status: 'done' } });
  assert.equal(res.status, 400);
  assert.equal(clogWrites(db).length, 0, 'nothing written');
});

test('un-marking a done item clears the completion date', async () => {
  const { db, res } = await call('admin', 'PUT', {
    id: 'clog-1', rows: [{ id: 'clog-1' }],
    body: { title: 'Fix roof', status: 'todo', doneOn: '2026-03-01' },
  });
  assert.equal(res.status, 200);
  const upd = db.statements.find(s => /^\s*UPDATE\s+committee_log/i.test(s.sql));
  assert.ok(upd, 'UPDATE issued');
  assert.match(upd.sql, /done_on\s*=\s*\?/);
  // Bind order: title, details, reportNote, category, status, targetDate, doneOn, ...
  assert.strictEqual(upd.params[6], null, 'done_on bound as strict null');
  assert.ok(!upd.params.includes('2026-03-01'), 'stale date not bound');
});

test('a tenant GET returns only published rows and no details column', async () => {
  const { db, res } = await call('tenant', 'GET', { rows: [] });
  assert.equal(res.status, 200);
  const sel = db.statements.find(s => /FROM committee_log/i.test(s.sql));
  assert.match(sel.sql, /include_in_report\s*=\s*1/);
  const fields = sel.sql.slice(0, sel.sql.search(/FROM committee_log/i));
  assert.doesNotMatch(fields, /details/i);
  assert.match(fields, /report_note/);
});

// The projection guard. `details` holds the committee's candid notes and
// `expense_id` is the handle on an expense's paperwork: resolving it yields
// supplier pricing and bank details, and the user's ruling is that inherited
// documents stay admin-only EVEN FOR A PUBLISHED ENTRY. A resident holding an
// expense id could walk it to a payment id (GET /api/expense-payments is
// readable by any session) and from there to a document id, so the id itself
// is the leak, not just the document. The tenant projection must name neither.
test('the tenant projection carries no expense link and no document handle', async () => {
  const row = {
    id: 'clog-1', title: 'ניקוי מאגר', report_note: 'נוקה', category: 'תחזוקה',
    status: 'done', target_date: null, done_on: '2026-03-14', include_in_report: 1,
    created_at: '2026-03-14 10:00:00',
  };
  const { db, res } = await call('tenant', 'GET', { rows: [row] });
  assert.equal(res.status, 200);
  const sel = db.statements.find(s => /FROM committee_log/i.test(s.sql));
  const fields = sel.sql.slice(0, sel.sql.search(/FROM committee_log/i));
  for (const forbidden of [/expense/i, /document/i, /\bdoc\b/i, /paid_on/i, /payment/i]) {
    assert.doesNotMatch(fields, forbidden,
      `the tenant projection now names ${forbidden} — expense paperwork must never reach a resident, published entry or not`);
  }
  // And the shape that actually goes over the wire, so a future edit that
  // decorates the tenant rows in JS (rather than in SQL) fails here too.
  const body = await res.json();
  const keys = Object.keys(body.items[0] || {});
  for (const k of keys) {
    assert.doesNotMatch(k, /expense|document|doc|payment|paidOn|details/i,
      `the tenant payload now carries "${k}"`);
  }
  assert.doesNotMatch(JSON.stringify(body), /expense|document|paidOn/i,
    'no expense/document data of any kind in the tenant body');
  assert.equal(body.expenseLinkAvailable, undefined, 'tenants are told nothing about the link at all');
});

test('the admin projection does carry the expense link', async () => {
  const { db, res } = await call('admin', 'GET', {
    rows: [{ id: 'clog-1', expense_id: 'exp-1' }], expenses: ['exp-1'],
  });
  assert.equal(res.status, 200);
  const sel = db.statements.find(s => /FROM committee_log/i.test(s.sql));
  assert.match(sel.sql.slice(0, sel.sql.search(/FROM committee_log/i)), /expense_id\s+AS\s+expenseId/);
  assert.equal((await res.json()).expenseLinkAvailable, true);
});

test('an un-migrated database (no expense_id column) still serves the committee log', async () => {
  for (const role of ['admin', 'tenant']) {
    const { db, res } = await call(role, 'GET', { rows: [{ id: 'clog-1' }], noExpenseIdColumn: true });
    assert.equal(res.status, 200, `${role} GET must not 500 before the one-time ALTER TABLE is applied`);
    const body = await res.json();
    assert.ok(Array.isArray(body.items), role);
    if (role === 'admin') assert.equal(body.expenseLinkAvailable, false, 'the admin UI is told to hide the picker');
  }
});

test('an un-migrated database still accepts writes, dropping the link', async () => {
  const post = await call('admin', 'POST', {
    body: { title: 'ניקוי', status: 'todo', expenseId: 'exp-1' },
    expenses: ['exp-1'], noExpenseIdColumn: true,
  });
  assert.equal(post.res.status, 201);
  const ins = clogWrites(post.db).filter(s => /^\s*INSERT/i.test(s.sql));
  assert.ok(ins.length >= 1);
  assert.doesNotMatch(ins[ins.length - 1].sql, /expense_id/, 'the retry drops the column');

  const put = await call('admin', 'PUT', {
    id: 'clog-1', rows: [{ id: 'clog-1' }],
    body: { title: 'ניקוי', status: 'todo', expenseId: 'exp-1' },
    expenses: ['exp-1'], noExpenseIdColumn: true,
  });
  assert.equal(put.res.status, 200);
  const upd = clogWrites(put.db).filter(s => /^\s*UPDATE/i.test(s.sql));
  assert.doesNotMatch(upd[upd.length - 1].sql, /expense_id/);
});

test('an expenseId is persisted, and an unknown expense is a 400 rather than a dropped link', async () => {
  const ok = await call('admin', 'POST', {
    body: { title: 'ניקוי', status: 'todo', expenseId: 'exp-1' }, expenses: ['exp-1'],
  });
  assert.equal(ok.res.status, 201);
  const ins = clogWrites(ok.db).find(s => /^\s*INSERT/i.test(s.sql));
  assert.match(ins.sql, /expense_id/);
  assert.ok(ins.params.includes('exp-1'), 'the link is bound');

  // Without the existence check an unknown id would hit the foreign key, the
  // missing-column retry would swallow it, and the entry would save with the
  // link silently gone.
  const bad = await call('admin', 'POST', {
    body: { title: 'ניקוי', status: 'todo', expenseId: 'exp-nope' }, expenses: ['exp-1'],
  });
  assert.equal(bad.res.status, 400);
  assert.equal(clogWrites(bad.db).length, 0, 'nothing written');
});

test('clearing the expense link binds a strict null', async () => {
  const { db, res } = await call('admin', 'PUT', {
    id: 'clog-1', rows: [{ id: 'clog-1' }],
    body: { title: 'ניקוי', status: 'todo', expenseId: null },
  });
  assert.equal(res.status, 200);
  const upd = clogWrites(db).find(s => /^\s*UPDATE/i.test(s.sql));
  assert.match(upd.sql, /expense_id\s*=\s*\?/);
  assert.strictEqual(upd.params[7], null, 'expense_id bound as strict null');
  assert.ok(!db.statements.some(s => /FROM expenses/i.test(s.sql)), 'no pointless existence check');
});

test('a tenant cannot set an expense link even on an endpoint that accepts one', async () => {
  for (const method of ['POST', 'PUT']) {
    const { db, res } = await call('tenant', method, {
      id: method === 'PUT' ? 'clog-1' : undefined,
      body: { title: 'x', status: 'todo', expenseId: 'exp-1' }, expenses: ['exp-1'],
    });
    assert.equal(res.status, 403, method);
    assert.equal(clogWrites(db).length, 0, method);
  }
});

test('a tenant cannot create, update or delete', async () => {
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const { db, res } = await call('tenant', method, {
      id: method === 'POST' ? undefined : 'clog-1',
      body: method === 'DELETE' ? undefined : { title: 'x', status: 'todo' },
    });
    assert.equal(res.status, 403, method);
    assert.equal(clogWrites(db).length, 0, method + ' wrote nothing');
  }
});

test('an admin GET returns every row with details', async () => {
  const { db, res } = await call('admin', 'GET', { rows: [{ id: 'clog-1', details: 'secret' }] });
  assert.equal(res.status, 200);
  const sel = db.statements.find(s => /FROM committee_log/i.test(s.sql));
  assert.doesNotMatch(sel.sql, /include_in_report\s*=\s*1/);
  assert.match(sel.sql.slice(0, sel.sql.search(/FROM committee_log/i)), /details/);
  assert.equal((await res.json()).items[0].details, 'secret');
});

test('includeInReport round-trips as 0/1', async () => {
  const on = await call('admin', 'POST', { body: { title: 'a', status: 'todo', includeInReport: true } });
  assert.equal(on.res.status, 201);
  assert.ok(clogWrites(on.db)[0].params.includes(1));
  const off = await call('admin', 'POST', { body: { title: 'b', status: 'todo' } });
  const p = clogWrites(off.db)[0].params;
  assert.ok(p.includes(0) && !p.includes(1));
});

test('public and demo copies of the committee-log API are identical', () => {
  const pub = readFileSync(join(__dir, '../functions/api/committee-log.js'), 'utf8');
  const demo = readFileSync(join(__dir, '../demo/functions/api/committee-log.js'), 'utf8');
  assert.equal(demo, pub);
});

test('a null or non-object JSON body is a 400, not a crash', async () => {
  for (const method of ['POST', 'PUT']) {
    for (const raw of ['null', '42']) {
      const db = fakeDB('admin', [{ id: 'clog-1' }]);
      const res = await api[method === 'POST' ? 'onRequestPost' : 'onRequestPut']({
        request: new Request('https://x.test/api/committee-log' + (method === 'PUT' ? '?id=clog-1' : ''), {
          method, headers: { 'content-type': 'application/json', cookie: await cookieFor() }, body: raw,
        }),
        env: { DB: db, SESSION_SECRET: SECRET },
      });
      assert.equal(res.status, 400, `${method} ${raw}`);
    }
  }
});

test('an invalid targetDate is a 400, not silently dropped', async () => {
  const { db, res } = await call('admin', 'POST', { body: { title: 'x', status: 'todo', targetDate: '2026-13-45' } });
  assert.equal(res.status, 400);
  assert.equal(clogWrites(db).length, 0);
});

test('a calendrically impossible date is a 400 (bad day, bad month, done_on too)', async () => {
  for (const body of [
    { title: 'x', status: 'todo', targetDate: '2026-02-30' },
    { title: 'x', status: 'todo', targetDate: '2026-00-10' },
    { title: 'x', status: 'done', doneOn: '2026-13-45' },
    { title: 'x', status: 'done', doneOn: '2026-04-31' },
  ]) {
    const { db, res } = await call('admin', 'POST', { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(clogWrites(db).length, 0);
  }
});

test('deleting a missing row is a 404 with no write and no audit entry', async () => {
  const { db, res } = await call('admin', 'DELETE', { id: 'nope', rows: [] });
  assert.equal(res.status, 404);
  assert.equal(clogWrites(db).length, 0);
  assert.ok(!db.statements.some(s => /audit_log/i.test(s.sql)));
});

test('list ordering has a deterministic tiebreaker', async () => {
  const { db } = await call('admin', 'GET');
  assert.match(db.statements.find(s => /FROM committee_log/i.test(s.sql)).sql, /created_at DESC, id DESC/);
});

test('committee i18n keys exist in both languages and both trees', () => {
  const keys = [
    'nav.committee', 'committee.status.done', 'committee.status.todo',
    'committee.add', 'committee.edit', 'committee.markDone', 'committee.unmarkDone',
    'committee.field.title', 'committee.field.details', 'committee.field.reportNote',
    'committee.field.reportNote.hint', 'committee.field.category',
    'committee.field.targetDate', 'committee.field.doneOn', 'committee.field.status',
    'exp.field.createLog', 'exp.field.createLog.hint',
    'committee.publish', 'committee.published',
    'committee.section.done', 'committee.section.planned',
    'committee.field.title.hint', 'committee.doneOnRequired',
    'committee.empty', 'committee.deleted', 'committee.saved', 'committee.print',
    'committee.field.expense', 'committee.field.expense.none', 'committee.field.expense.hint',
    'committee.expense.search', 'committee.expense.choose', 'committee.expense.change', 'committee.expense.clear', 'committee.expense.count', 'committee.expense.noMatch',
    'committee.expense.linked', 'committee.expense.missing', 'committee.expense.noPayment',
    'committee.expense.paidOn', 'committee.expense.contact', 'committee.expense.docs', 'committee.expense.unavailable',
    'reports.committee.heading', 'reports.committee.done', 'reports.committee.planned',
  ];
  const root = dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../public/assets/js/i18n.js', '../demo/public/assets/js/i18n.js']) {
    const src = readFileSync(join(root, rel), 'utf8');
    for (const k of keys) {
      const hits = src.split(`'${k}':`).length - 1;
      assert.equal(hits, 2, `${rel} should define ${k} twice (he + en), found ${hits}`);
    }
  }
});

test('all four copies of the committee rules module are byte-identical', () => {
  const paths = [
    '../public/assets/js/committee-log.js',
    '../demo/public/assets/js/committee-log.js',
    '../functions/lib/committee-log-rules.js',
    '../demo/functions/lib/committee-log-rules.js',
  ];
  const [base, ...rest] = paths.map((p) => readFileSync(join(__dir, p), 'utf8'));
  rest.forEach((src, i) => assert.equal(src, base, `${paths[i + 1]} drifted from ${paths[0]}`));
});

test('monthly email committee query never selects details and only mails published, done work', () => {
  for (const rel of ['../functions/lib/monthly-report.js', '../demo/functions/lib/monthly-report.js']) {
    const src = readFileSync(join(__dir, rel), 'utf8');
    const m = /FROM committee_log[\s\S]*?ORDER BY/.exec(src);
    assert.ok(m, `${rel}: committee query not found; update this guard, do not delete it`);
    const q = src.slice(src.lastIndexOf('SELECT', m.index), m.index + m[0].length);
    assert.doesNotMatch(q, /details/i,
      `${rel}: the monthly email query now references "details". That column holds the committee's PRIVATE notes and this email is sent to EVERY resident unattended. Do not select it.`);
    assert.ok(q.includes('include_in_report = 1'),
      `${rel}: the monthly email query no longer filters include_in_report = 1; unpublished items would be mailed to every resident.`);
    assert.ok(q.includes("status = 'done'"),
      `${rel}: the monthly email query no longer filters status = 'done'; planned work would be mailed to every resident.`);
  }
});

// ---------------------------------------------------------------------------
// Expense link. An entry stores only `expense_id` and re-resolves the expense,
// its nearest payment and that payment's documents on every render. The
// documents are ADMIN-ONLY even when the entry is published — the tests at the
// bottom of this block are the guard on that.
// ---------------------------------------------------------------------------

const PAYMENTS = [
  { id: 'epay-jan', expenseId: 'exp-1', paidOn: '2026-01-10', amount: 100 },
  { id: 'epay-mar', expenseId: 'exp-1', paidOn: '2026-03-20', amount: 110 },
  { id: 'epay-jun', expenseId: 'exp-1', paidOn: '2026-06-05', amount: 120 },
  { id: 'epay-other', expenseId: 'exp-2', paidOn: '2026-03-21', amount: 999 },
];
const EXPENSES = [
  { id: 'exp-1', name: 'חברת ניקיון' },
  { id: 'exp-2', name: 'חשמל' },
];
const DOCS = [
  { id: 'doc-mar', name: 'invoice-march.pdf', displayName: 'חשבונית מרץ', links: [{ type: 'expense_payment', targetId: 'epay-mar' }] },
  { id: 'doc-mar-2', name: 'receipt-march.pdf', displayName: 'קבלה מרץ', links: [{ type: 'expense_payment', targetId: 'epay-mar' }] },
  { id: 'doc-jan', name: 'invoice-jan.pdf', displayName: 'חשבונית ינואר', links: [{ type: 'expense_payment', targetId: 'epay-jan' }] },
  { id: 'doc-other', name: 'elsewhere.pdf', displayName: 'אחר', links: [{ type: 'ticket', targetId: 'tkt-1' }] },
];
const SOURCES = { expenses: EXPENSES, payments: PAYMENTS, documents: DOCS };

test('entryDate prefers done_on, then target_date, then created_at', () => {
  assert.equal(entryDate({ status: 'done', done_on: '2026-03-14', target_date: '2026-01-01', created_at: '2025-12-01 09:00:00' }), '2026-03-14');
  assert.equal(entryDate({ status: 'todo', target_date: '2026-01-01', created_at: '2025-12-01 09:00:00' }), '2026-01-01');
  assert.equal(entryDate({ status: 'todo', created_at: '2025-12-01 09:00:00' }), '2025-12-01');
  assert.equal(entryDate({ status: 'done', doneOn: '2026-03-14', createdAt: '2025-12-01T09:00:00Z' }), '2026-03-14');
  assert.equal(entryDate({ status: 'todo', createdAt: '2025-12-01T09:00:00Z' }), '2025-12-01');
  assert.equal(entryDate(null), null);
  assert.equal(entryDate({ status: 'todo' }), null);
});

test('nearestPayment picks the payment closest to the entry date', () => {
  const near = (iso) => nearestPayment(PAYMENTS.filter(p => p.expenseId === 'exp-1'), { status: 'done', done_on: iso });
  assert.equal(near('2026-03-18').id, 'epay-mar');
  assert.equal(near('2026-01-11').id, 'epay-jan');
  assert.equal(near('2026-05-20').id, 'epay-jun');
});

test('an entry dated before every payment takes the earliest one', () => {
  const p = nearestPayment(PAYMENTS.filter(x => x.expenseId === 'exp-1'), { status: 'todo', target_date: '2020-01-01' });
  assert.equal(p.id, 'epay-jan');
});

test('an entry dated after every payment takes the latest one', () => {
  const p = nearestPayment(PAYMENTS.filter(x => x.expenseId === 'exp-1'), { status: 'done', done_on: '2030-01-01' });
  assert.equal(p.id, 'epay-jun');
});

test('an equidistant tie goes to the earlier payment, deterministically', () => {
  const two = [
    { id: 'epay-b', expenseId: 'exp-1', paidOn: '2026-03-20' },
    { id: 'epay-a', expenseId: 'exp-1', paidOn: '2026-03-10' },
  ];
  // 2026-03-15 is five days from each: the earlier payment wins, whatever the
  // input order and whatever the ids sort like.
  assert.equal(nearestPayment(two, { status: 'done', done_on: '2026-03-15' }).id, 'epay-a');
  assert.equal(nearestPayment(two.slice().reverse(), { status: 'done', done_on: '2026-03-15' }).id, 'epay-a');
  // Same day, different rows: the lower id breaks the tie so the pick is stable.
  const sameDay = [
    { id: 'epay-z', expenseId: 'exp-1', paidOn: '2026-03-15' },
    { id: 'epay-a', expenseId: 'exp-1', paidOn: '2026-03-15' },
  ];
  assert.equal(nearestPayment(sameDay, { status: 'done', done_on: '2026-03-15' }).id, 'epay-a');
  assert.equal(nearestPayment(sameDay.slice().reverse(), { status: 'done', done_on: '2026-03-15' }).id, 'epay-a');
});

test('payments with no paid_on rank after every dated one, but still resolve', () => {
  const mixed = [
    { id: 'epay-undated', expenseId: 'exp-1', paidOn: null },
    { id: 'epay-dated', expenseId: 'exp-1', paidOn: '2029-01-01' },
  ];
  assert.equal(nearestPayment(mixed, { status: 'done', done_on: '2026-03-15' }).id, 'epay-dated');
  const onlyUndated = [
    { id: 'epay-z', expenseId: 'exp-1', paidOn: null },
    { id: 'epay-a', expenseId: 'exp-1', paidOn: '' },
  ];
  assert.equal(nearestPayment(onlyUndated, { status: 'done', done_on: '2026-03-15' }).id, 'epay-a');
  assert.equal(nearestPayment([], { status: 'done', done_on: '2026-03-15' }), null);
  assert.equal(nearestPayment(null, { status: 'done', done_on: '2026-03-15' }), null);
});

test('nearest-payment selection reads dates from the string, not through Date()', () => {
  const modUrl = new URL('../public/assets/js/committee-log.js', import.meta.url).href;
  const script = `
    import { nearestPayment, entryDate } from ${JSON.stringify(modUrl)};
    const ps = [
      { id: 'p-dec', paidOn: '2025-12-31' },
      { id: 'p-jan', paidOn: '2026-01-02' },
    ];
    console.log(JSON.stringify({
      offset: new Date(2026, 0, 1).getTimezoneOffset(),
      pick: nearestPayment(ps, { status: 'done', done_on: '2026-01-01' }).id,
      day: entryDate({ status: 'done', done_on: '2026-01-01' }),
    }));
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'America/Los_Angeles' }, encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.ok(out.offset > 0, 'child must really be west of UTC');
  // Both payments are one day away; the earlier wins the tie, and the entry's
  // own day must not have slipped to 2025-12-31.
  assert.deepEqual({ pick: out.pick, day: out.day }, { pick: 'p-dec', day: '2026-01-01' });
});

test('resolveExpenseLink inherits the nearest payment date and only its documents', () => {
  const r = resolveExpenseLink({ id: 'clog-1', status: 'done', done_on: '2026-03-18', expense_id: 'exp-1' }, SOURCES);
  assert.equal(r.status, 'linked');
  assert.equal(r.expenseName, 'חברת ניקיון');
  assert.equal(r.paymentId, 'epay-mar');
  assert.equal(r.paidOn, '2026-03-20');
  assert.deepEqual(r.documents.map(d => d.id).sort(), ['doc-mar', 'doc-mar-2'],
    'only the chosen payment\'s documents are inherited');
});

test('documents attached to the expense itself are inherited too, once each', () => {
  const documents = [...DOCS,
    { id: 'doc-contract', links: [{ type: 'expense', targetId: 'exp-1' }] },
    { id: 'doc-both', links: [{ type: 'expense', targetId: 'exp-1' }, { type: 'expense_payment', targetId: 'epay-mar' }] },
    { id: 'doc-exp2', links: [{ type: 'expense', targetId: 'exp-2' }] },
  ];
  const item = { id: 'clog-1', status: 'done', done_on: '2026-03-18', expense_id: 'exp-1' };
  assert.deepEqual(resolveExpenseLink(item, { ...SOURCES, documents }).documents.map(d => d.id).sort(),
    ['doc-both', 'doc-contract', 'doc-mar', 'doc-mar-2']);
  assert.deepEqual(resolveExpenseLink(item, { ...SOURCES, documents, payments: [] }).documents.map(d => d.id).sort(),
    ['doc-both', 'doc-contract'], 'an expense with no payments still shows its own documents');
});

test('a write that fails for any other reason is not retried without the link', async () => {
  for (const message of ['D1_ERROR: FOREIGN KEY constraint failed', 'D1_ERROR: Network connection lost']) {
    const db = fakeDB('admin', [], { expenses: ['exp-1'] });
    const prepare = db.prepare;
    db.prepare = (sql) => {
      const st = prepare(sql);
      if (/INSERT INTO committee_log/i.test(sql)) st.run = async () => { throw new Error(message); };
      return st;
    };
    await assert.rejects(api.onRequestPost({
      request: new Request('https://x.test/api/committee-log', {
        method: 'POST', headers: { 'content-type': 'application/json', cookie: await cookieFor() },
        body: JSON.stringify({ title: 'x', status: 'todo', expenseId: 'exp-1' }),
      }),
      env: { DB: db, SESSION_SECRET: SECRET },
    }), new RegExp(message.slice(10)));
    assert.equal(db.statements.filter(x => /INSERT INTO committee_log/i.test(x.sql)).length, 1);
  }
});

test('a draft from a new expense is linked, unpublished, and dated by the expense', () => {
  const draft = (e) => draftFromExpense({ id: 'exp-9', name: ' מעלית ', category: 'תחזוקה', notes: 'private', type: 'oneoff', ...e }, '2026-12-26');
  assert.deepEqual(draft({ oneOffDate: '2026-12-20' }), {
    title: 'מעלית', category: 'תחזוקה', status: 'done', targetDate: null, doneOn: '2026-12-20',
    includeInReport: false, expenseId: 'exp-9',
  });
  const recurring = draft({ type: 'monthly', oneOffDate: '2027-02-01', startDate: '2026-12-01', endDate: '2027-11-30' });
  assert.deepEqual([recurring.status, recurring.doneOn], ['done', '2026-12-01'], 'a recurring expense gives its start date');
  assert.equal(draft({ type: 'monthly' }).doneOn, '2026-12-26', 'today when it has no date');
  const future = draft({ oneOffDate: '2027-02-01' });
  assert.deepEqual([future.status, future.doneOn, future.targetDate], ['todo', null, '2027-02-01']);
  assert.equal(draft({ name: 'x'.repeat(300) }).title.length, 200, 'fits the title limit');
});

test('marking an entry done uses the date of its expense, not the day of the click', () => {
  const at = (e) => doneDateFor(e, '2026-12-26');
  assert.equal(at({ type: 'oneoff', oneOffDate: '2026-05-19' }), '2026-05-19');
  assert.equal(at({ type: 'oneoff', oneOffDate: '2027-01-10' }), '2026-12-26', 'not a date in the future');
  assert.equal(at(undefined), '2026-12-26', 'no expense');
});

test('the entry inherits the contact of the linked expense', () => {
  const contacts = [{ id: 'c1', company: 'א' }, { id: 'c2', company: 'ב' }];
  const at = (contactId) => resolveExpenseLink({ id: 'x', status: 'todo', expense_id: 'exp-1' },
    { ...SOURCES, contacts, expenses: [{ id: 'exp-1', name: 'n', contactId }] }).contact;
  assert.equal(at('c2').company, 'ב');
  assert.equal(at(null), null);
  assert.equal(at('deleted'), null);
});

test('an entry with no expense link resolves to null', () => {
  assert.equal(resolveExpenseLink({ id: 'clog-1', status: 'todo' }, SOURCES), null);
  assert.equal(resolveExpenseLink({ id: 'clog-1', status: 'todo', expense_id: null }, SOURCES), null);
  assert.equal(resolveExpenseLink(null, SOURCES), null);
});

test('an expense with no payments yet shows the name alone, no date, no documents', () => {
  const r = resolveExpenseLink({ id: 'clog-1', status: 'done', done_on: '2026-03-18', expenseId: 'exp-2' },
    { ...SOURCES, payments: [] });
  assert.deepEqual(
    { status: r.status, expenseName: r.expenseName, paymentId: r.paymentId, paidOn: r.paidOn, docs: r.documents },
    { status: 'linked', expenseName: 'חשמל', paymentId: null, paidOn: null, docs: [] },
  );
});

test('a deleted expense leaves the entry intact and reports the link as removed', () => {
  const r = resolveExpenseLink({ id: 'clog-1', status: 'done', done_on: '2026-03-18', expense_id: 'exp-gone' }, SOURCES);
  assert.deepEqual(r, {
    expenseId: 'exp-gone', status: 'missing', expenseName: null, contact: null,
    paymentId: null, paidOn: null, documents: [],
  });
});

test('resolveExpenseLink never reaches across expenses, and is inert on junk input', () => {
  const r = resolveExpenseLink({ id: 'clog-1', status: 'done', done_on: '2026-03-21', expense_id: 'exp-1' }, SOURCES);
  assert.equal(r.paymentId, 'epay-mar', 'exp-2 has a payment one day closer; it must not be chosen');
  for (const bad of [null, undefined, {}, { expenses: null, payments: null, documents: null }]) {
    const x = resolveExpenseLink({ id: 'c', status: 'todo', expense_id: 'exp-1', created_at: '2026-03-01' }, bad);
    assert.deepEqual(x, { expenseId: 'exp-1', status: 'missing', expenseName: null, contact: null, paymentId: null, paidOn: null, documents: [] });
  }
  const noLinks = [{ id: 'd1', name: 'x' }, { id: 'd2', name: 'y', links: null }];
  const r2 = resolveExpenseLink({ id: 'c', status: 'done', done_on: '2026-03-18', expense_id: 'exp-1' },
    { ...SOURCES, documents: noLinks });
  assert.deepEqual(r2.documents, []);
});

// The report surfaces are identical for admin and tenant by design ("what the
// admin prints is exactly what residents received"), so an inherited document
// appearing there would publish an invoice to every resident. These guards are
// cheap and pin the one rule that cannot be re-litigated at review time.
test('no report surface resolves the expense link', () => {
  for (const rel of [
    '../public/assets/js/views/reports.js', '../demo/public/assets/js/views/reports.js',
    '../functions/lib/monthly-report.js', '../demo/functions/lib/monthly-report.js',
  ]) {
    const src = readFileSync(join(__dir, rel), 'utf8');
    assert.doesNotMatch(src, /resolveExpenseLink/,
      `${rel}: a report surface now resolves the committee-log expense link. Inherited expense documents are ADMIN-ONLY even for a published entry — they carry supplier pricing and bank details. Do not render them here.`);
  }
});

test('the monthly email never selects the committee expense link', () => {
  for (const rel of ['../functions/lib/monthly-report.js', '../demo/functions/lib/monthly-report.js']) {
    const src = readFileSync(join(__dir, rel), 'utf8');
    const m = /FROM committee_log[\s\S]*?ORDER BY/.exec(src);
    assert.ok(m, `${rel}: committee query not found; update this guard, do not delete it`);
    const q = src.slice(src.lastIndexOf('SELECT', m.index), m.index + m[0].length);
    assert.doesNotMatch(q, /expense_id/i,
      `${rel}: the monthly email query now selects expense_id. This email goes to EVERY resident unattended.`);
  }
});

for (const rel of ['../schema.sql', '../demo/schema.sql']) {
  test(`${rel} creates committee_log with expense_id and still has no ALTER TABLE`, () => {
    const sql = readFileSync(join(__dir, rel), 'utf8');
    const m = /CREATE TABLE IF NOT EXISTS committee_log[\s\S]*?\n\);/.exec(sql);
    assert.ok(m, 'committee_log CREATE TABLE not found');
    assert.match(m[0], /expense_id\s+TEXT REFERENCES expenses\(id\) ON DELETE SET NULL/,
      'a fresh install must get the column from the CREATE TABLE');
    // An ALTER TABLE here would run on every deploy and break idempotency; the
    // one-time migration for existing databases lives in docs/operations.md.
    assert.doesNotMatch(sql.replace(/^\s*--.*$/gm, ''), /\bALTER\s+TABLE\b/i,
      'schema.sql re-runs on every deploy; ALTER TABLE belongs in docs/operations.md');
  });
}

test('the one-time expense_id migration is documented for existing databases', () => {
  const doc = readFileSync(join(__dir, '../docs/operations.md'), 'utf8');
  assert.match(doc, /ALTER TABLE committee_log ADD COLUMN expense_id/,
    'docs/operations.md must carry the one-time ALTER TABLE for databases that predate the column');
});
