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

function fakeDB(role, rows = []) {
  const statements = [];
  const session = {
    id: SID, role, apartmentId: role === 'tenant' ? 'apt-1' : null, userLabel: 'tester',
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
        async first() {
          if (/FROM sessions s/i.test(sql)) return session;
          if (/FROM committee_log/i.test(sql)) return rows[0] || null;
          return null;
        },
        async all() { return { results: rows }; },
      };
    },
  };
}

async function cookieFor() {
  const token = await signToken(JSON.stringify({ sid: SID, exp: new Date(Date.now() + 3600_000).toISOString() }), SECRET);
  return 'vaad_session=' + token;
}

async function call(role, method, { id, body, rows } = {}) {
  const db = fakeDB(role, rows);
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
    'committee.field.targetDate', 'committee.field.doneOn',
    'committee.publish', 'committee.published',
    'committee.section.done', 'committee.section.planned',
    'committee.field.title.hint', 'committee.doneOnRequired',
    'committee.empty', 'committee.deleted', 'committee.saved', 'committee.print',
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
