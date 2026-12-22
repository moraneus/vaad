# Expense Name-Group As A Real Series — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make a group of same-named expenses behave as one series — its ledger reports all twelve months of a year, and its header can add the next month inheriting the parent's general details.

**Architecture:** A new dependency-free module `expense-series.js` holds the pure per-month aggregation rules, extracted verbatim from `calc.js`'s `expenseStatusForMonth`. `calc.js` keeps its existing export as a thin wrapper over that module and gains a group-scoped sibling. The expenses view then swaps its single-expense ledger for a group-scoped one and grows two new buttons. No schema change, no backend change, no data migration.

**Tech Stack:** Vanilla ES modules, no build step. Cloudflare Pages + D1. Tests run under `node --test` via `npm test`.

## Global Constraints

- **This directory is not a git repository.** `git rev-parse` fails in `/Users/moraneus/Projects/vaad`. Every task therefore ends with a **verification** step instead of a commit. Do not run `git init` — the user has not asked for it.
- **Demo parity is mandatory.** `demo/` is a full parallel copy, not an overlay. Every change lands in both trees. Verified at time of writing: `public/assets/js/calc.js` and `public/assets/js/views/expenses.js` are **byte-identical** to their `demo/public/...` twins, so `cp` is safe for those. `i18n.js` **differs** by exactly two lines (the `app.demoBanner` key, HE at line 12 and EN at line 1567) and must be **hand-edited** — never `cp` it.
- **Never deploy production.** `wrangler pages deploy` against `vaad-bayit` is the user's job. Deploying `demo-vaad-bayit` is fine.
- **Admin-only writes.** Every new button renders under an `isAdmin` check and every new handler calls `requireAdmin()` first.
- **`expense-series.js` must have zero imports.** `utils.js` transitively loads `i18n.js`, which touches `document` at module scope; anything importing it dies under `node --test` with `document is not defined`. This is the same reason `fee-resolver.js` is dependency-free — follow that precedent exactly.
- **Logical type convention:** a decorating subtype wins over the stored type. Read it as `e.subtype || e.type` everywhere, matching `expenses.js:822`.

---

## File Structure

| File | Responsibility |
|---|---|
| `public/assets/js/expense-series.js` | **New.** Pure aggregation: expected-per-month rules and group summing. No imports. |
| `demo/public/assets/js/expense-series.js` | **New.** Byte-identical copy. |
| `test/expense-series.test.js` | **New.** Unit tests for the pure module + a public/demo identity guard + an i18n key guard. |
| `public/assets/js/calc.js` | **Modify.** `expenseStatusForMonth` becomes a wrapper; add `expenseGroupStatusForMonth`. |
| `public/assets/js/views/expenses.js` | **Modify.** Group-scoped ledger, group header actions, quick-add dialog, row-level add button. |
| `public/assets/js/i18n.js` | **Modify.** Seven new keys in both the `he` and `en` blocks. |

---

### Task 1: Pure aggregation module

**Files:**
- Create: `public/assets/js/expense-series.js`
- Create: `demo/public/assets/js/expense-series.js` (byte-identical)
- Test: `test/expense-series.test.js`

**Interfaces:**
- Consumes: nothing. This module is a leaf.
- Produces:
  - `monthInRange(year: number, month: number, startDate: string|null, endDate: string|null) → boolean`
  - `rateAtMonth(history: Array<{effectiveFrom?: string, from?: string, amount: number}>|null, year: number, month: number) → object|null`
  - `expectedForMonth(expense: object, year: number, month: number) → number`
  - `aggregateExpenseMonth(expenses: object[], allPayments: object[], year: number, month: number) → { expected: number, actual: number, diff: number, status: 'paid'|'partial'|'unpaid'|'none', payments: object[], perExpense: Array<{ expense: object, expected: number, actual: number, remaining: number, payments: object[] }> }`

- [ ] **Step 1: Write the failing tests**

Create `test/expense-series.test.js`:

```js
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
  assert.equal(Number(yearExpected.toFixed(2)), 90.00);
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
  assert.equal(stPartial.diff, 10 - 31.20);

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

test('public and demo copies of expense-series.js are identical', () => {
  const pub = readFileSync(join(__dir, '../public/assets/js/expense-series.js'), 'utf8');
  const demo = readFileSync(join(__dir, '../demo/public/assets/js/expense-series.js'), 'utf8');
  assert.equal(pub, demo, 'demo copy has drifted — re-copy it');
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test`
Expected: FAIL — `Cannot find module .../public/assets/js/expense-series.js`

- [ ] **Step 3: Write the module**

Create `public/assets/js/expense-series.js`:

```js
// Pure, dependency-free expense-series aggregation.
//
// This file is shared VERBATIM in two places and must stay identical:
//   - public/assets/js/expense-series.js       (browser client, via calc.js)
//   - demo/public/assets/js/expense-series.js  (demo client)
//   - exercised directly by test/expense-series.test.js (node:test)
//
// It has NO imports on purpose. utils.js transitively loads i18n.js, which
// touches `document` at module scope, so anything importing it cannot run
// under `node --test`. Keeping this dependency-free — plain data in, plain
// data out — is what lets the rules be unit-tested without a browser. Same
// reasoning as fee-resolver.js.

// True when (year, month) falls inside [startDate..endDate] at month
// granularity. Either bound may be null/empty, meaning open on that side.
export function monthInRange(year, month, startDate, endDate) {
  const cur = year * 12 + (month - 1);
  if (startDate) {
    const s = new Date(startDate);
    if (cur < s.getFullYear() * 12 + s.getMonth()) return false;
  }
  if (endDate) {
    const e = new Date(endDate);
    if (cur > e.getFullYear() * 12 + e.getMonth()) return false;
  }
  return true;
}

// Most recent rate-history entry effective at or before (year, month).
// Accepts `effectiveFrom` or `from` on each entry. Returns the entry or null.
export function rateAtMonth(history, year, month) {
  if (!history || !history.length) return null;
  const target = year * 12 + (month - 1);
  let best = null;
  for (const item of history) {
    const f = item.effectiveFrom || item.from;
    if (!f) continue;
    const d = new Date(f);
    const idx = d.getFullYear() * 12 + d.getMonth();
    if (idx <= target && (!best || idx >= best.idx)) best = { idx, item };
  }
  return best ? best.item : null;
}

// Expected outlay for ONE expense in ONE month:
//   monthly / installments — the month's rate, when inside [start..end]
//   annual                 — the full amount, in billDate's month only
//   oneoff                 — the amount, in oneOffDate's month only
// Closed or paused expenses expect nothing, so a shelved row can't make a
// month look unpaid.
export function expectedForMonth(expense, year, month) {
  const e = expense;
  if (!e || e.status === 'closed' || e.status === 'paused') return 0;
  // Rate history wins over the flat amount; falls back when absent or when
  // no entry is effective yet.
  const rate = () => {
    const hit = rateAtMonth(e.rateHistory, year, month);
    return hit ? (Number(hit.amount) || 0) : (Number(e.amount) || 0);
  };
  if (e.type === 'monthly' || e.type === 'installments') {
    return monthInRange(year, month, e.startDate, e.endDate) ? rate() : 0;
  }
  if (e.type === 'annual') {
    if (!e.billDate) return 0;
    const bd = new Date(e.billDate);
    if (bd.getMonth() + 1 !== month) return 0;
    return monthInRange(year, month, e.startDate, e.endDate) ? rate() : 0;
  }
  if (e.type === 'oneoff') {
    if (!e.oneOffDate) return 0;
    const od = new Date(e.oneOffDate);
    return od.getFullYear() === year && od.getMonth() + 1 === month
      ? (Number(e.amount) || 0)
      : 0;
  }
  return 0;
}

// Aggregate a whole name-group for one month. `expenses` is the group's
// members (one element for the per-row case); `allPayments` is every
// expense_payment row — it is filtered here.
//
// Frozen payments are returned in `payments` so the UI can render them muted,
// but are excluded from `actual` so a shelved row can't flip a month to paid.
export function aggregateExpenseMonth(expenses, allPayments, year, month) {
  const members = expenses || [];
  const ids = new Set(members.map(e => e.id));
  const inMonth = (allPayments || []).filter(
    p => ids.has(p.expenseId) && p.year === year && p.month === month
  );
  const perExpense = members.map(e => {
    const pays = inMonth.filter(p => p.expenseId === e.id);
    const expected = expectedForMonth(e, year, month);
    const actual = pays
      .filter(p => !p.frozen)
      .reduce((s, p) => s + (Number(p.amount) || 0), 0);
    return { expense: e, expected, actual, remaining: expected - actual, payments: pays };
  });
  const expected = perExpense.reduce((s, x) => s + x.expected, 0);
  const actual = perExpense.reduce((s, x) => s + x.actual, 0);
  const status = actual === 0
    ? (expected > 0 ? 'unpaid' : 'none')
    : actual >= expected ? 'paid' : 'partial';
  return { expected, actual, diff: actual - expected, status, payments: inMonth, perExpense };
}
```

- [ ] **Step 4: Copy to the demo tree**

Run: `cp public/assets/js/expense-series.js demo/public/assets/js/expense-series.js`

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npm test`
Expected: PASS — all eleven tests in `expense-series.test.js`, plus the pre-existing `fee-resolver.test.js` suite still green.

- [ ] **Step 6: Verify**

Run: `diff public/assets/js/expense-series.js demo/public/assets/js/expense-series.js && echo IDENTICAL`
Expected: `IDENTICAL`, no diff output.

---

### Task 2: Rewire `calc.js` onto the pure module

**Files:**
- Modify: `public/assets/js/calc.js:11-13` (imports), `public/assets/js/calc.js:280-319` (`expenseStatusForMonth`)
- Copy: `demo/public/assets/js/calc.js`
- Test: `test/expense-series.test.js` (no new tests — Task 1's suite covers the rules; this task must not change behaviour)

**Interfaces:**
- Consumes: `aggregateExpenseMonth` from Task 1.
- Produces:
  - `expenseStatusForMonth(expenseId: string, year: number, month: number) → aggregate` — unchanged signature and shape, existing callers untouched.
  - `expenseGroupStatusForMonth(expenses: object[], year: number, month: number) → aggregate` — new, consumed by Task 3.

- [ ] **Step 1: Add the import**

In `public/assets/js/calc.js`, directly below the existing `fee-resolver` import at line 13, add:

```js
import { aggregateExpenseMonth } from './expense-series.js';
```

- [ ] **Step 2: Replace `expenseStatusForMonth`**

Replace the whole body of `expenseStatusForMonth` (currently `calc.js:280-319`) with:

```js
// Status of ONE expense in one month. Thin wrapper over the pure aggregator
// in expense-series.js — the rules live there so they can be unit-tested
// without a store. Shape is unchanged; every existing caller is unaffected.
export function expenseStatusForMonth(expenseId, year, month) {
  const e = getExpenses().find(x => x.id === expenseId);
  // Deliberately keeps the historical not-found shape, including status
  // 'unpaid' rather than 'none'. Changing it would ripple into the reports.
  if (!e) return { expected: 0, actual: 0, status: 'unpaid', payments: [] };
  return aggregateExpenseMonth([e], getExpensePayments(), year, month);
}

// Status of a whole name-group (see groupExpensesByName in views/expenses.js)
// in one month. Members are passed in rather than looked up, because the
// caller owns the grouping rule.
export function expenseGroupStatusForMonth(expenses, year, month) {
  return aggregateExpenseMonth(expenses || [], getExpensePayments(), year, month);
}
```

Leave the module-private `annualRateAt` (`calc.js:182`) in place — `expectedExpensesForMonth` still uses it. That leaves the expected-amount rules expressed twice in the codebase; unifying them would pull the reports into this change, so it is deliberately out of scope. Add this comment directly above `annualRateAt` so the next reader knows:

```js
// NOTE: expense-series.js expresses these same expected-amount rules for the
// ledger. If you change one, change the other. They were left separate to
// keep the reports out of the name-group series change (2026-08-07).
```

- [ ] **Step 3: Run the tests**

Run: `npm test`
Expected: PASS — nothing should have changed behaviourally.

- [ ] **Step 4: Copy to the demo tree and verify**

```bash
cp public/assets/js/calc.js demo/public/assets/js/calc.js
diff public/assets/js/calc.js demo/public/assets/js/calc.js && echo IDENTICAL
```
Expected: `IDENTICAL`.

- [ ] **Step 5: Verify in the browser**

Run `npm run dev`, open the expenses view, expand a monthly expense's inline payments block and open any row's `ביצוע` ledger. Both must look exactly as before this task. This is a pure refactor — any visible change is a bug.

---

### Task 3: Group-scoped ledger

**Files:**
- Modify: `public/assets/js/views/expenses.js:7` (import), `:280-283` (wiring), `:390-502` (`openExpenseLedger`), `:846-863` (group header)
- Modify: `public/assets/js/i18n.js` (after `:556` for he, after `:2110` for en)
- Copy: `demo/public/assets/js/views/expenses.js`; hand-edit `demo/public/assets/js/i18n.js`

**Interfaces:**
- Consumes: `expenseGroupStatusForMonth` from Task 2; the existing `expGroupKey(name)` at `expenses.js:26`.
- Produces: `openExpenseLedger({ name: string, expenses: object[] })` — signature **changed** from `(exp)`. Task 4 does not call it.

- [ ] **Step 1: Add the i18n keys**

In `public/assets/js/i18n.js`, insert after line 556 (`'exp.group.mixed': 'מעורב',`):

```js
    'exp.group.ledger': 'ביצוע',
    'exp.ledger.groupTitle': 'ביצוע תשלומים · {name} ({n} רשומות)',
```

And after line 2110 (`'exp.group.mixed': 'Mixed',`):

```js
    'exp.group.ledger': 'Ledger',
    'exp.ledger.groupTitle': 'Payment ledger · {name} ({n} records)',
```

- [ ] **Step 2: Update the import**

In `public/assets/js/views/expenses.js` line 7, add `expenseGroupStatusForMonth` to the `calc.js` import list:

```js
import { knownCategories, expenseStatusForMonth, expenseGroupStatusForMonth, availableYears, expenseDerivedStatus } from '../calc.js';
```

- [ ] **Step 3: Rewrite `openExpenseLedger` to take a group**

Replace the function signature and the parts of the body that assume a single expense. The changed lines within `expenses.js:390-502`:

```js
// `group` is { name, expenses[] }. A single-member group is the per-row case
// and behaves exactly as before.
function openExpenseLedger(group) {
  const session = getSession();
  const isAdmin = session.role === 'admin';
  const memberIds = group.expenses.map(e => e.id);
  const isGroup = memberIds.length > 1;
  let ledgerYear = new Date().getFullYear();

  // Re-resolve from the store on every refresh so a payment recorded inside
  // the dialog is reflected without reopening it.
  const currentMembers = () => getExpenses().filter(e => memberIds.includes(e.id));

  const m = openModal({
    title: isGroup
      ? t('exp.ledger.groupTitle', { name: group.name, n: memberIds.length })
      : t('exp.ledger.title', { name: group.name }),
    size: 'lg',
    body: '<div id="ledger-content"></div>',
    footer: `
      ${isAdmin && !isGroup ? `<button class="btn btn--primary" data-act="add-pay">${Icon.plus} ${esc(t('exp.ledger.markPaid'))}</button>` : ''}
      <button class="btn" data-act="close">${esc(t('common.close'))}</button>
    `,
  });
  m.footerEl.querySelector('[data-act="close"]').addEventListener('click', () => m.close());
```

The footer's `רישום תשלום` button is intentionally dropped for multi-member groups: it would have no unambiguous expense to attach to. Multi-member months are paid through the per-month quick-pay buttons instead.

Inside `refresh()`, replace the per-month loop's first lines and the quick-pay button:

```js
  const refresh = () => {
    const c = m.bodyEl.querySelector('#ledger-content');
    const members = currentMembers();
    let totalExpected = 0, totalActual = 0;
    const rows = [];
    for (let mn = 1; mn <= 12; mn++) {
      const st = expenseGroupStatusForMonth(members, ledgerYear, mn);
      totalExpected += st.expected;
      totalActual += st.actual;
      const badge =
        st.status === 'paid' ? `<span class="badge badge--success">${esc(t('reports.expense.paid'))}</span>` :
        st.status === 'partial' ? `<span class="badge badge--warning">${esc(t('reports.expense.partial'))}</span>` :
        st.status === 'unpaid' ? `<span class="badge badge--danger">${esc(t('reports.expense.unpaid'))}</span>` :
        '<span class="muted">—</span>';
      // One quick-pay button per member still owing this month — in practice
      // exactly one, since a month belongs to a single member row. The button
      // carries its own expense id so the payment lands on the right row.
      const quickBtns = isAdmin
        ? st.perExpense
            .filter(x => x.remaining > 0)
            .map(x => `<button class="btn btn--sm btn--accent" data-act="quick-epay" data-eid="${esc(x.expense.id)}" data-y="${ledgerYear}" data-m="${mn}" data-amt="${x.remaining}" title="${esc(t('exp.ledger.quickPay'))}">✓ ${esc(t('exp.ledger.quickPay'))} (${fmtCurrency(x.remaining)})</button>`)
            .join('')
        : '';
      rows.push(`
        <tr>
          <td>${monthName(mn)} ${ledgerYear}</td>
          <td class="num muted">${st.expected > 0 ? fmtCurrency(st.expected) : '—'}</td>
          <td class="num text-success">${st.actual > 0 ? fmtCurrency(st.actual) : '—'}</td>
          <td>${badge}</td>
          <td>
            <div class="vstack" style="gap:6px">
              ${quickBtns}
              ${st.payments.map(p => `
                <div class="hstack" style="gap:6px; font-size:13px">
                  <span>${fmtCurrency(p.amount)} · ${fmtDate(p.paidOn)}</span>
                  ${isAdmin ? `<button class="btn btn--sm btn--icon" data-act="del-epay" data-pid="${p.id}" title="${esc(t('common.delete'))}">${Icon.trash}</button>` : ''}
                </div>
              `).join('')}
            </div>
          </td>
        </tr>
      `);
    }
```

Everything from `setHTML(c, ...)` through the `del-epay` handler stays byte-for-byte as it is. Replace only the quick-pay handler so it targets the button's own expense:

```js
    // Quick mark-as-paid: one-click record of the remaining amount with
    // today's date, against the member that owns this month.
    c.querySelectorAll('[data-act="quick-epay"]').forEach(b => b.addEventListener('click', async () => {
      if (!requireAdmin()) return;
      b.disabled = true;
      const expenseId = b.dataset.eid;
      const year = Number(b.dataset.y);
      const month = Number(b.dataset.m);
      const amount = Number(b.dataset.amt);
      const member = currentMembers().find(x => x.id === expenseId);
      try {
        await upsertExpensePayment({ expenseId, year, month, amount, paidOn: todayISO(), method: member?.defaultMethod || 'bank' });
        toast(t('exp.ledger.quickPay.recorded', { amount: fmtCurrency(amount) }), 'success');
        refresh();
        renderExpenses();
      } catch (err) {
        toast(err.message || t('common.error'), 'danger');
        b.disabled = false;
      }
    }));
```

And the footer handler, which now only exists for single-member groups:

```js
  m.footerEl.querySelector('[data-act="add-pay"]')?.addEventListener('click', () => {
    const only = currentMembers()[0];
    if (!only) return;
    openExpensePaymentDialog(only, () => { refresh(); renderExpenses(); }, ledgerYear);
  });
```

- [ ] **Step 4: Update the per-row call site**

Replace `expenses.js:280-283` with:

```js
  document.querySelectorAll('[data-act="ledger"]').forEach(b => b.addEventListener('click', () => {
    const e = getExpenses().find(x => x.id === b.dataset.id);
    if (!e) return;
    openExpenseLedger({ name: e.name, expenses: [e] });
  }));
```

- [ ] **Step 5: Add the group header's ledger button**

In `renderExpenseGroupRows`, replace the empty actions cell at `expenses.js:861` (`<td class="actions"></td>`) with:

```js
      <td class="actions">
        <button class="btn btn--sm" data-act="group-ledger" data-key="${esc(g.key)}" title="${esc(t('exp.group.ledger'))}">${esc(t('exp.group.ledger'))}</button>
      </td>
```

- [ ] **Step 6: Wire the group ledger button**

Add directly after the `[data-act="ledger"]` handler block:

```js
  // Group ledger — resolves members from the FULL expense list, not the
  // filtered one, so narrowing the list's date range doesn't shrink the
  // ledger back down to a single month.
  document.querySelectorAll('[data-act="group-ledger"]').forEach(b => b.addEventListener('click', () => {
    const key = b.dataset.key;
    const members = getExpenses().filter(e => expGroupKey(e.name) === key);
    if (!members.length) return;
    openExpenseLedger({ name: members[0].name, expenses: members });
  }));
```

- [ ] **Step 7: Sync the demo tree**

```bash
cp public/assets/js/views/expenses.js demo/public/assets/js/views/expenses.js
```

Then hand-edit `demo/public/assets/js/i18n.js`, adding the same two he keys and two en keys from Step 1. Do **not** `cp` i18n.js — it carries `app.demoBanner`, which a copy would destroy.

- [ ] **Step 8: Verify**

```bash
npm test
diff public/assets/js/views/expenses.js demo/public/assets/js/views/expenses.js && echo EXPENSES-IDENTICAL
diff public/assets/js/i18n.js demo/public/assets/js/i18n.js
```
Expected: tests pass; `EXPENSES-IDENTICAL`; the i18n diff shows **exactly two lines**, both `app.demoBanner`.

Then run `npm run dev` and confirm: the עמלות בנק header now has a `ביצוע` button; opening it shows May 14.40, June 31.20, July 26.40, August 18.00 with the other months `—`; the year total reads 90.00; each row's own `ביצוע` still shows just its month.

---

### Task 4: Quick-add month, inheriting from the parent

**Files:**
- Modify: `public/assets/js/views/expenses.js` (group header, `renderExpenseRow` actions, new `openAddMonthDialog`, wiring)
- Modify: `public/assets/js/i18n.js` (he after the Task 3 keys, en likewise)
- Copy: `demo/public/assets/js/views/expenses.js`; hand-edit `demo/public/assets/js/i18n.js`

**Interfaces:**
- Consumes: `expGroupKey` (`expenses.js:26`), `upsertExpense` and `uploadDocument` (already imported at `expenses.js:3`).
- Produces: `openAddMonthDialog(groupName: string, onSaved: () => void)`.

- [ ] **Step 1: Add the i18n keys**

In `public/assets/js/i18n.js`, alongside the Task 3 he keys:

```js
    'exp.group.addMonth': 'הוסף חודש',
    'exp.group.addMonth.title': 'הוספת חודש · {name}',
    'exp.group.addMonth.inherits': 'פרטים כלליים נלקחים מ{name}',
    'exp.group.addMonth.duplicate': 'כבר קיימת רשומה לחודש זה',
    'exp.group.addMonth.added': 'נוסף חודש חדש',
```

And alongside the en keys:

```js
    'exp.group.addMonth': 'Add month',
    'exp.group.addMonth.title': 'Add month · {name}',
    'exp.group.addMonth.inherits': 'General details taken from {name}',
    'exp.group.addMonth.duplicate': 'An entry already exists for this month',
    'exp.group.addMonth.added': 'Month added',
```

- [ ] **Step 2: Write the quick-add dialog**

Add this function to `public/assets/js/views/expenses.js`, directly after `openExpenseLedger`:

```js
// Quick-add of the next month under an existing name-group. Everything except
// date and amount is inherited from the group's most recent member, so the
// recurring "the bill arrived" case is two fields rather than a full form.
function openAddMonthDialog(groupName, onSaved) {
  if (!requireAdmin()) return;
  const key = expGroupKey(groupName);
  const members = getExpenses().filter(e => expGroupKey(e.name) === key);
  if (!members.length) return;

  // Parent = the most recent member by date. One-off-like rows carry
  // oneOffDate; startDate is the fallback for anything else.
  const dateOf = (e) => e.oneOffDate || e.startDate || '';
  const parent = members.slice().sort((a, b) => String(dateOf(b)).localeCompare(String(dateOf(a))))[0];
  const logicalType = parent.subtype || parent.type;

  // Same day-of-month as the parent, one month on, clamped to the target
  // month's last day so a 31st doesn't spill into the month after.
  const nextMonthISO = (iso) => {
    const d = iso ? new Date(iso) : new Date();
    const day = d.getDate();
    const y = d.getFullYear();
    const mIdx = d.getMonth() + 1;
    const lastDay = new Date(y, mIdx + 1, 0).getDate();
    const target = new Date(y, mIdx, Math.min(day, lastDay));
    const yy = target.getFullYear();
    const mm = String(target.getMonth() + 1).padStart(2, '0');
    const dd = String(target.getDate()).padStart(2, '0');
    return `${yy}-${mm}-${dd}`;
  };

  const monthHasEntry = (iso) => {
    if (!iso) return false;
    const d = new Date(iso);
    return members.some(e => {
      if (!e.oneOffDate) return false;
      const od = new Date(e.oneOffDate);
      return od.getFullYear() === d.getFullYear() && od.getMonth() === d.getMonth();
    });
  };

  const inheritLine = [
    parent.category || '—',
    t('exp.type.' + logicalType),
    paymentMethodLabel(parent.defaultMethod),
  ].join(' · ');

  const m = openModal({
    title: t('exp.group.addMonth.title', { name: parent.name }),
    body: `
      <form id="add-month-form" class="vstack" style="gap:12px">
        <div class="muted" style="font-size:13px">${esc(inheritLine)}</div>
        <div class="field field--required">
          <label class="field__label">${esc(t('exp.field.oneoffDate'))}</label>
          <input class="input" type="date" name="oneOffDate" value="${esc(nextMonthISO(dateOf(parent)))}" required />
          <div class="field__hint" id="add-month-dup" style="display:none; color:var(--c-warning)">${esc(t('exp.group.addMonth.duplicate'))}</div>
        </div>
        <div class="field field--required">
          <label class="field__label">${esc(t('exp.field.amount'))}</label>
          <input class="input" type="number" name="amount" step="0.01" min="0" required />
        </div>
        <div class="field">
          <label class="field__label">${esc(t('exp.payment.field.files'))}</label>
          <div id="add-month-queue" style="display:flex; flex-direction:column; gap:6px; margin-top:8px"></div>
          <div style="margin-top:8px">
            <input type="file" id="add-month-files-input" accept="image/*,application/pdf" multiple style="display:none" />
            <button type="button" class="btn btn--sm" id="add-month-files-btn">${Icon.upload} ${esc(t('exp.dialog.addFiles'))}</button>
          </div>
        </div>
      </form>
    `,
    footer: `
      <button class="btn" data-act="cancel">${esc(t('common.cancel'))}</button>
      <button class="btn btn--primary" data-act="save">${esc(t('common.add'))}</button>
    `,
  });

  // Live duplicate hint — a month may legitimately carry two charges, so this
  // warns without blocking.
  const dateEl = m.bodyEl.querySelector('input[name="oneOffDate"]');
  const dupEl = m.bodyEl.querySelector('#add-month-dup');
  const syncDup = () => { dupEl.style.display = monthHasEntry(dateEl.value) ? 'block' : 'none'; };
  dateEl.addEventListener('change', syncDup);
  syncDup();

  // File queue — same shape as the payment dialog's.
  const pendingFiles = [];
  const queueEl = m.bodyEl.querySelector('#add-month-queue');
  const fileInput = m.bodyEl.querySelector('#add-month-files-input');
  const renderQueue = () => {
    if (!pendingFiles.length) { setHTML(queueEl, ''); return; }
    setHTML(queueEl, `
      <div class="muted" style="font-size:12px">${esc(t('exp.dialog.filesPending', { n: pendingFiles.length }))}</div>
      ${pendingFiles.map((entry, i) => `
        <div class="hstack" style="border:1px solid var(--c-border); padding:6px 10px; border-radius:8px; font-size:13px; gap:8px">
          <span title="${esc(entry.file.name)}">${Icon.document}</span>
          <input class="input pending-name-input" type="text" data-i="${i}" value="${esc(entry.displayName)}" style="flex:1; min-width:120px; font-size:13px; padding:4px 8px" />
          <button type="button" class="btn btn--sm btn--icon" data-rm-i="${i}" title="${esc(t('common.delete'))}">${Icon.trash}</button>
        </div>
      `).join('')}
    `);
    queueEl.querySelectorAll('[data-rm-i]').forEach(b => b.addEventListener('click', () => {
      pendingFiles.splice(Number(b.dataset.rmI), 1);
      renderQueue();
    }));
    queueEl.querySelectorAll('.pending-name-input').forEach(el => el.addEventListener('input', () => {
      const i = Number(el.dataset.i);
      if (pendingFiles[i]) pendingFiles[i].displayName = el.value;
    }));
  };
  m.bodyEl.querySelector('#add-month-files-btn').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    for (const f of fileInput.files || []) pendingFiles.push({ file: f, displayName: f.name });
    fileInput.value = '';
    renderQueue();
  });

  m.footerEl.querySelector('[data-act="cancel"]').addEventListener('click', () => m.close());
  m.footerEl.querySelector('[data-act="save"]').addEventListener('click', async () => {
    const f = m.bodyEl.querySelector('#add-month-form');
    const data = Object.fromEntries(new FormData(f).entries());
    if (!data.amount) { toast(t('exp.amountRequired'), 'warning'); return; }
    if (!data.oneOffDate) { toast(t('exp.oneoffDateRequired'), 'warning'); return; }
    const saveBtn = m.footerEl.querySelector('[data-act="save"]');
    saveBtn.disabled = true;
    try {
      // Everything but date and amount is inherited. defaultMethod and
      // contactId are included deliberately — the full form's name-autofill
      // does not copy them.
      const saved = await upsertExpense({
        name: parent.name,
        category: parent.category || '',
        type: logicalType,
        amount: Number(data.amount),
        oneOffDate: data.oneOffDate,
        notes: parent.notes || '',
        status: 'active',
        defaultMethod: parent.defaultMethod || '',
        contactId: parent.contactId || '',
      });
      let uploadFails = 0;
      const newId = saved?.id;
      if (newId) {
        for (const entry of pendingFiles) {
          try { await uploadDocument(entry.file, { type: 'expense', id: newId }, entry.displayName); }
          catch (err) { uploadFails++; toast(`${entry.file.name}: ${err.message || t('common.error')}`, 'danger'); }
        }
      }
      if (uploadFails === 0) toast(t('exp.group.addMonth.added'), 'success');
      m.close();
      if (onSaved) onSaved();
    } catch (err) {
      toast(err.message || t('common.error'), 'danger');
      saveBtn.disabled = false;
    }
  });
}
```

- [ ] **Step 3: Add the group header button**

In `renderExpenseGroupRows`, extend the actions cell added in Task 3. Immediately before the `const header = ` template, add:

```js
  // "Add month" only makes sense for a uniform group of single-date rows.
  // A monthly/installments series already covers a continuous range, and a
  // mixed group has no unambiguous parent type.
  const uniformType = types.size === 1 ? (items[0].subtype || items[0].type) : null;
  const canAddMonth = isAdmin && (uniformType === 'variable_monthly' || uniformType === 'oneoff');
```

Then make the actions cell:

```js
      <td class="actions">
        <button class="btn btn--sm" data-act="group-ledger" data-key="${esc(g.key)}" title="${esc(t('exp.group.ledger'))}">${esc(t('exp.group.ledger'))}</button>
        ${canAddMonth ? `<button class="btn btn--sm btn--primary" data-act="group-add-month" data-key="${esc(g.key)}" title="${esc(t('exp.group.addMonth'))}">${Icon.plus} ${esc(t('exp.group.addMonth'))}</button>` : ''}
      </td>
```

- [ ] **Step 4: Add the standalone-row button**

In `renderExpenseRow`, inside the `<td class="actions">` block, directly after the existing `ledger` button at `expenses.js:782`, add:

```js
        ${isAdmin && !groupCtx && e.subtype === 'variable_monthly' ? `<button class="btn btn--sm btn--primary" data-act="row-add-month" data-id="${e.id}" title="${esc(t('exp.group.addMonth'))}">${Icon.plus} ${esc(t('exp.group.addMonth'))}</button>` : ''}
```

The `!groupCtx` guard matters: group children render through this same function, so without it a four-member group would show four add buttons instead of the header's one.

- [ ] **Step 5: Wire both buttons**

Add after the `group-ledger` handler from Task 3:

```js
  document.querySelectorAll('[data-act="group-add-month"]').forEach(b => b.addEventListener('click', () => {
    const members = getExpenses().filter(e => expGroupKey(e.name) === b.dataset.key);
    if (!members.length) return;
    openAddMonthDialog(members[0].name, () => renderExpenses());
  }));
  document.querySelectorAll('[data-act="row-add-month"]').forEach(b => b.addEventListener('click', () => {
    const e = getExpenses().find(x => x.id === b.dataset.id);
    if (!e) return;
    openAddMonthDialog(e.name, () => renderExpenses());
  }));
```

- [ ] **Step 6: Sync the demo tree**

```bash
cp public/assets/js/views/expenses.js demo/public/assets/js/views/expenses.js
```

Hand-edit `demo/public/assets/js/i18n.js` with the same five he keys and five en keys from Step 1.

- [ ] **Step 7: Verify the i18n keys exist everywhere**

Append this test to `test/expense-series.test.js`:

```js
test('new i18n keys exist in both languages and both trees', () => {
  const keys = [
    'exp.group.ledger', 'exp.ledger.groupTitle', 'exp.group.addMonth',
    'exp.group.addMonth.title', 'exp.group.addMonth.inherits',
    'exp.group.addMonth.duplicate', 'exp.group.addMonth.added',
  ];
  for (const rel of ['../public/assets/js/i18n.js', '../demo/public/assets/js/i18n.js']) {
    const src = readFileSync(join(__dir, rel), 'utf8');
    for (const k of keys) {
      const hits = src.split(`'${k}':`).length - 1;
      assert.equal(hits, 2, `${rel} should define ${k} twice (he + en), found ${hits}`);
    }
  }
});
```

Run: `npm test`
Expected: PASS.

- [ ] **Step 8: Verify**

```bash
npm test
diff public/assets/js/views/expenses.js demo/public/assets/js/views/expenses.js && echo EXPENSES-IDENTICAL
diff public/assets/js/i18n.js demo/public/assets/js/i18n.js
```
Expected: tests pass; `EXPENSES-IDENTICAL`; the i18n diff shows exactly the two `app.demoBanner` lines.

---

### Task 5: End-to-end verification and demo deploy

**Files:** none modified. This task proves the work.

- [ ] **Step 1: Full test run**

Run: `npm test`
Expected: every test in `fee-resolver.test.js` and `expense-series.test.js` passes.

- [ ] **Step 2: Confirm no backend or schema drift**

```bash
diff public/assets/js/calc.js demo/public/assets/js/calc.js && echo CALC-OK
diff public/assets/js/expense-series.js demo/public/assets/js/expense-series.js && echo SERIES-OK
diff schema.sql demo/schema.sql | head -20
```
Expected: `CALC-OK` and `SERIES-OK`. The `schema.sql` diff must be **unchanged from before this work** — the root file carries a legacy owner-migration block the demo omits, and this plan adds nothing to either.

- [ ] **Step 3: Manual check against the local dev server**

Run `npm run dev` and walk through, as an admin:

1. The עמלות בנק group header shows `ביצוע` and `+ הוסף חודש`.
2. Its `ביצוע` shows May 14.40, June 31.20, July 26.40, August 18.00; the other eight months `—`; the year total 90.00.
3. Narrow the list's date filter to August only, then reopen the group ledger — it must **still** show all four months, because members resolve from the full list.
4. `+ הוסף חודש` opens pre-set to 04.09.2026 with an empty amount, and the summary line reads `בנק · חודשית משתנה · <method>`.
5. Save it with an amount; the new row joins the group, and the ledger now shows five months.
6. Set the date back to August in the add dialog — the duplicate hint appears but saving is still allowed.
7. A `monthly` expense group shows `ביצוע` but **no** add button.
8. A single `variable_monthly` row (no group) shows the add button on the row itself.

- [ ] **Step 4: Confirm the tenant view is unchanged**

Log in as a tenant. Neither `+ הוסף חודש` nor any quick-pay button may render, and the group `ביצוע` must open read-only. This matches the project rule that tenants are strictly read-only while reads stay unfiltered.

- [ ] **Step 5: Deploy the demo**

```bash
cd demo && npx wrangler pages deploy ./public --project-name=demo-vaad-bayit
```

Then repeat the Step 3 walk-through against `demo-vaad-bayit.pages.dev`.

- [ ] **Step 6: Stop — do not deploy production**

Report that the production source under `public/` is ready and leave the `wrangler pages deploy ./public --project-name=vaad-bayit` push to the user.

---

## Self-Review

**Spec coverage.** Every section of `docs/superpowers/specs/2026-08-07-expense-name-group-series-design.md` maps to a task: series identity via `expGroupKey` (Task 3 Step 6), the pure aggregator and its preserved rules (Task 1), the `expenseStatusForMonth` wrapper (Task 2), the group ledger and its quick-pay resolution (Task 3), both new affordances and the uniform-type gate (Task 4 Steps 3–4), the quick-add dialog with its inheritance list, date default, and duplicate hint (Task 4 Step 2), all seven i18n keys (Tasks 3 and 4 Step 1), demo parity (every task's sync step), and the full test list (Task 1 Step 1 plus Task 4 Step 7).

**Placeholder scan.** No TBD, TODO, "similar to Task N", or "add error handling" — every code step carries the actual code.

**Type consistency.** `aggregateExpenseMonth` returns `perExpense` entries with `remaining`, which Task 3's quick-pay filter and Task 1's tests both read. `expenseGroupStatusForMonth(expenses, year, month)` takes an array in both its definition (Task 2) and its call site (Task 3). `openExpenseLedger` takes `{ name, expenses }` at its definition and at both call sites. `openAddMonthDialog(groupName, onSaved)` matches both wirings.

**Two deviations from the spec worth flagging to the reviewer:**

1. The spec said the aggregator would live in `calc.js`. It cannot — `calc.js` imports `store.js` and `utils.js`, and `utils.js` transitively loads `i18n.js`, which touches `document` at module scope. Verified: `node -e "import('./public/assets/js/utils.js')"` fails with `document is not defined`. The aggregator therefore lives in its own dependency-free `expense-series.js`, following the existing `fee-resolver.js` precedent. `calc.js` still exposes the same public functions, so nothing else changes.
2. The spec did not say what the ledger's footer `רישום תשלום` button does for a multi-member group. It has no unambiguous target, so Task 3 hides it for groups; per-month quick-pay covers that case.
