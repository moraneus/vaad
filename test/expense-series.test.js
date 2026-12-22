// Unit tests for the pure expense-series aggregator.
// Run with: npm test
//
// These exercise the expected-vs-actual rules with plain data — no database,
// no DOM — and guard that the public and demo copies stay byte-identical.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  aggregateExpenseMonth,
  expectedForMonth,
  monthInRange,
  lifecycleStatus,
  closedWithoutEnd,
} from '../public/assets/js/expense-series.js';

const __dir = dirname(fileURLToPath(import.meta.url));

// A "חודשית משתנה" member — stored as a one-off carrying a single date,
// exactly as functions/api/expenses.js:48 maps the logical type.
function bankFee(id, isoDate, amount) {
  return {
    id, name: 'עמלות בנק', category: 'בנק',
    type: 'oneoff', subtype: 'variable_monthly',
    amount, oneOffDate: isoDate, status: 'active',
  };
}

// The group from the bug report: four months, four separate rows.
const GROUP = [
  bankFee('e-may', '2026-05-04', 14.40),
  bankFee('e-jun', '2026-06-04', 31.20),
  bankFee('e-jul', '2026-07-05', 26.40),
  bankFee('e-aug', '2026-08-06', 18.00),
];

const PAID = [
  { id: 'p1', expenseId: 'e-may', year: 2026, month: 5, amount: 14.40 },
  { id: 'p2', expenseId: 'e-jun', year: 2026, month: 6, amount: 31.20 },
  { id: 'p3', expenseId: 'e-jul', year: 2026, month: 7, amount: 26.40 },
  { id: 'p4', expenseId: 'e-aug', year: 2026, month: 8, amount: 18.00 },
];

test('group reports every member month, not just one', () => {
  const byMonth = {};
  for (let m = 1; m <= 12; m++) {
    byMonth[m] = aggregateExpenseMonth(GROUP, PAID, 2026, m);
  }
  assert.equal(byMonth[5].expected, 14.40);
  assert.equal(byMonth[6].expected, 31.20);
  assert.equal(byMonth[7].expected, 26.40);
  assert.equal(byMonth[8].expected, 18.00);
  assert.equal(byMonth[5].status, 'paid');
  assert.equal(byMonth[8].status, 'paid');
  // The eight months with no member carry no obligation at all.
  for (const m of [1, 2, 3, 4, 9, 10, 11, 12]) {
    assert.equal(byMonth[m].expected, 0, `month ${m} expected`);
    assert.equal(byMonth[m].actual, 0, `month ${m} actual`);
    assert.equal(byMonth[m].status, 'none', `month ${m} status`);
  }
  const yearExpected = Object.values(byMonth).reduce((s, x) => s + x.expected, 0);
  assert.equal(yearExpected, 90.00);
});

test('a month resolves to the single member that owns it', () => {
  const july = aggregateExpenseMonth(GROUP, PAID, 2026, 7);
  const owing = july.perExpense.filter(x => x.expected > 0);
  assert.equal(owing.length, 1);
  assert.equal(owing[0].expense.id, 'e-jul');
  assert.equal(owing[0].remaining, 0);
});

test('single-member group matches the old per-expense rules', () => {
  const monthly = { id: 'm', type: 'monthly', amount: 100, status: 'active',
                    startDate: '2026-03-01', endDate: '2026-06-30' };
  assert.equal(aggregateExpenseMonth([monthly], [], 2026, 4).expected, 100);
  assert.equal(aggregateExpenseMonth([monthly], [], 2026, 7).expected, 0);

  const annual = { id: 'a', type: 'annual', amount: 1200, status: 'active',
                   startDate: '2026-01-01', endDate: '2026-12-31',
                   billDate: '2026-09-15' };
  assert.equal(aggregateExpenseMonth([annual], [], 2026, 9).expected, 1200);
  assert.equal(aggregateExpenseMonth([annual], [], 2026, 8).expected, 0);

  const inst = { id: 'i', type: 'installments', amount: 250, status: 'active',
                 startDate: '2026-02-01', endDate: '2026-05-31' };
  assert.equal(aggregateExpenseMonth([inst], [], 2026, 5).expected, 250);
  assert.equal(aggregateExpenseMonth([inst], [], 2026, 6).expected, 0);

  const one = { id: 'o', type: 'oneoff', amount: 75, status: 'active',
                oneOffDate: '2026-04-20' };
  assert.equal(aggregateExpenseMonth([one], [], 2026, 4).expected, 75);
  assert.equal(aggregateExpenseMonth([one], [], 2026, 5).expected, 0);
});

test('rate history wins over the flat amount', () => {
  const e = { id: 'r', type: 'monthly', amount: 100, status: 'active',
              startDate: '2026-01-01', endDate: '2026-12-31',
              rateHistory: [
                { effectiveFrom: '2026-01-01', amount: 100 },
                { effectiveFrom: '2026-06-01', amount: 140 },
              ] };
  assert.equal(expectedForMonth(e, 2026, 5), 100);
  assert.equal(expectedForMonth(e, 2026, 6), 140);
  assert.equal(expectedForMonth(e, 2026, 12), 140);
});

test('frozen payments show but do not count toward actual', () => {
  const pays = [
    { id: 'f1', expenseId: 'e-aug', year: 2026, month: 8, amount: 18.00, frozen: true },
  ];
  const st = aggregateExpenseMonth(GROUP, pays, 2026, 8);
  assert.equal(st.payments.length, 1, 'still returned for display');
  assert.equal(st.actual, 0, 'excluded from the total');
  assert.equal(st.status, 'unpaid', 'must not flip to paid');
});

test('closed and paused members expect nothing', () => {
  const closed = { ...GROUP[0], status: 'closed' };
  const paused = { ...GROUP[1], status: 'paused' };
  assert.equal(expectedForMonth(closed, 2026, 5), 0);
  assert.equal(expectedForMonth(paused, 2026, 6), 0);
  assert.equal(aggregateExpenseMonth([closed, paused], [], 2026, 5).status, 'none');
});

test('partial and over payment across a group', () => {
  const partial = [{ id: 'x', expenseId: 'e-jun', year: 2026, month: 6, amount: 10 }];
  const stPartial = aggregateExpenseMonth(GROUP, partial, 2026, 6);
  assert.equal(stPartial.status, 'partial');
  assert.equal(stPartial.diff, -21.20);

  const over = [{ id: 'y', expenseId: 'e-jun', year: 2026, month: 6, amount: 40 }];
  assert.equal(aggregateExpenseMonth(GROUP, over, 2026, 6).status, 'paid');
});

test('two members in one month sum together', () => {
  const twice = [...GROUP, bankFee('e-aug2', '2026-08-19', 5.00)];
  const st = aggregateExpenseMonth(twice, PAID, 2026, 8);
  assert.equal(st.expected, 23.00);
  assert.equal(st.actual, 18.00);
  assert.equal(st.status, 'partial');
  assert.equal(st.perExpense.filter(x => x.remaining > 0).length, 1);
});

test('an empty group is inert', () => {
  const st = aggregateExpenseMonth([], PAID, 2026, 8);
  assert.equal(st.expected, 0);
  assert.equal(st.actual, 0);
  assert.equal(st.status, 'none');
  assert.deepEqual(st.perExpense, []);
});

test('monthInRange treats open bounds as unbounded', () => {
  assert.equal(monthInRange(2026, 5, null, null), true);
  assert.equal(monthInRange(2026, 5, '2026-05-31', null), true, 'start month is inclusive');
  assert.equal(monthInRange(2026, 4, '2026-05-01', null), false);
  assert.equal(monthInRange(2026, 12, null, '2026-12-01'), true, 'end month is inclusive');
  assert.equal(monthInRange(2027, 1, null, '2026-12-31'), false);
});

test('float drift: 0.1 + 0.2 = 0.3 settled by single payment is fully paid', () => {
  // Regression test for IEEE float precision. 0.1 + 0.2 !== 0.3 in binary float.
  // Without rounding, the expected sum would be 0.30000000000000004, making a
  // ₪0.30 payment split across both read as partial, and leaving a phantom
  // ₪0.00+ remainder. With rounding to agorot, this settles cleanly.
  const m1 = { id: 'm1', type: 'oneoff', amount: 0.1, status: 'active', oneOffDate: '2026-05-04' };
  const m2 = { id: 'm2', type: 'oneoff', amount: 0.2, status: 'active', oneOffDate: '2026-05-04' };
  const pays = [
    { id: 'p1', expenseId: 'm1', year: 2026, month: 5, amount: 0.1 },
    { id: 'p2', expenseId: 'm2', year: 2026, month: 5, amount: 0.2 },
  ];
  const st = aggregateExpenseMonth([m1, m2], pays, 2026, 5);
  assert.equal(st.status, 'paid', 'should be paid, not partial');
  assert.equal(st.actual, 0.3);
  assert.equal(st.expected, 0.3);
  const withRemainder = st.perExpense.filter(x => x.remaining > 0);
  assert.equal(withRemainder.length, 0, 'no member should have remaining > 0');
});

// ---- Ending a recurring expense ("סיום הוצאה") ----
// Closing keeps every recorded payment and every historical expectation,
// and stops demands from the month after the chosen one.

test('a closed expense reads as done, even with an uncovered month', () => {
  assert.equal(lifecycleStatus({ status: 'closed' }), 'done');
});

test('a paused expense reads as frozen, not done', () => {
  assert.equal(lifecycleStatus({ status: 'paused' }), 'frozen');
});

test('an active expense defers to the payment walk', () => {
  assert.equal(lifecycleStatus({ status: 'active' }), null);
  assert.equal(lifecycleStatus({}), null);
});

test('lifecycleStatus is inert on missing input', () => {
  assert.equal(lifecycleStatus(null), null);
  assert.equal(lifecycleStatus(undefined), null);
});

test('a closed expense WITH an end date keeps contributing to its own months', () => {
  // The range check owns the cut-off, so May..October still report what they
  // expected while the contract was live.
  const e = { status: 'closed', startDate: '2026-05-01', endDate: '2026-10-31' };
  assert.equal(closedWithoutEnd(e), false);
  assert.equal(monthInRange(2026, 5, e.startDate, e.endDate), true, 'May still counts');
  assert.equal(monthInRange(2026, 10, e.startDate, e.endDate), true, 'October still counts');
  assert.equal(monthInRange(2026, 11, e.startDate, e.endDate), false, 'November is not demanded');
  assert.equal(monthInRange(2026, 12, e.startDate, e.endDate), false, 'December is not demanded');
});

test('a closed expense WITHOUT an end date is skipped everywhere', () => {
  assert.equal(closedWithoutEnd({ status: 'closed', startDate: '2026-05-01' }), true);
  assert.equal(closedWithoutEnd({ status: 'closed', endDate: '' }), true);
});

test('closedWithoutEnd only ever fires on closed rows', () => {
  assert.equal(closedWithoutEnd({ status: 'active' }), false);
  assert.equal(closedWithoutEnd({ status: 'paused' }), false);
  assert.equal(closedWithoutEnd(null), false);
});

test('public and demo copies of expense-series.js are identical', () => {
  const pub = readFileSync(join(__dir, '../public/assets/js/expense-series.js'), 'utf8');
  const demo = readFileSync(join(__dir, '../demo/public/assets/js/expense-series.js'), 'utf8');
  assert.equal(pub, demo, 'demo copy has drifted — re-copy it');
});

test('new i18n keys exist in both languages and both trees', () => {
  const keys = [
    'exp.group.ledger', 'exp.ledger.groupTitle', 'exp.group.addMonth',
    'exp.group.addMonth.title', 'exp.group.addMonth.inherits',
    'exp.group.addMonth.duplicate', 'exp.group.addMonth.added',
    // Ending a recurring expense.
    'exp.row.close', 'exp.row.reopen', 'exp.closed', 'exp.reopened',
    'exp.close.title', 'exp.close.intro', 'exp.close.lastMonth',
    'exp.close.confirm', 'exp.close.unpaidWarning',
    'exp.reopen.title', 'exp.reopen.message',
  ];
  for (const rel of ['../public/assets/js/i18n.js', '../demo/public/assets/js/i18n.js']) {
    const src = readFileSync(join(__dir, rel), 'utf8');
    for (const k of keys) {
      const hits = src.split(`'${k}':`).length - 1;
      assert.equal(hits, 2, `${rel} should define ${k} twice (he + en), found ${hits}`);
    }
  }
});

for (const rel of ['../schema.sql', '../demo/schema.sql']) {
  test(`${rel} does not rewrite expense end dates on deploy`, () => {
    const sql = readFileSync(join(__dir, rel), 'utf8');
    assert.ok(!/UPDATE\s+expenses\s+SET\s+end_date/i.test(sql),
      'a one-time migration left in place runs on every deploy');
  });
}

// An INSERT ... SELECT (or UPDATE/DELETE on app data) in a schema file runs on
// every deploy, so it is a permanent data migration over existing rows.
for (const rel of ['../schema.sql', '../demo/schema.sql']) {
  test(`${rel} has no INSERT ... SELECT data migrations`, () => {
    const sql = readFileSync(join(__dir, rel), 'utf8')
      .replace(/^\s*--.*$/gm, '');
    const stmts = sql.split(';');
    const bad = stmts.filter(s => /\bINSERT\s+(OR\s+\w+\s+)?INTO\b[\s\S]*?\bSELECT\b/i.test(s)
      && !/\bVALUES\b/i.test(s.split(/\bSELECT\b/i)[0]));
    assert.deepEqual(bad.map(s => s.trim().slice(0, 60)), [],
      'INSERT ... SELECT re-runs on every deploy and undoes deletions');
  });
}

// Schema files re-run on every deploy, so any statement that rewrites or
// removes existing rows is a permanent data migration. FK actions such as
// "ON DELETE CASCADE" / "ON UPDATE SET NULL" are DDL and are not matched.
for (const rel of ['../schema.sql', '../demo/schema.sql']) {
  test(`${rel} has no UPDATE or DELETE data statements`, () => {
    const sql = readFileSync(join(__dir, rel), 'utf8').replace(/^\s*--.*$/gm, '');
    const found = [];
    for (const m of sql.matchAll(/\bUPDATE\s+(?:OR\s+\w+\s+)?[\w"`.\[\]]+\s+SET\b|\bDELETE\s+FROM\b/gi)) {
      found.push(sql.slice(m.index, m.index + 60).replace(/\s+/g, ' '));
    }
    assert.deepEqual(found, [], 'UPDATE/DELETE in a schema file runs on every deploy');
  });
}
