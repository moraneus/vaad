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

// Money is shekels-and-agorot. Independently-summed float totals can differ
// by ~1e-15, which would make a fully-paid month read as 'partial' and leave
// a phantom remainder on perExpense. Round to agorot (2 decimal places) before
// comparing.
const agorot = (n) => Math.round((Number(n) || 0) * 100) / 100;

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

// Lifecycle states that settle an expense's badge on their own, without
// looking at a single payment. Returns null when neither applies and the
// caller must walk the months to decide.
//
//   'closed' → 'done'   The admin ended it deliberately: the contract ran
//                       out, or the supplier was swapped mid-run. Terminal,
//                       so it reads as finished even when a month inside its
//                       active range was never fully covered — that shortfall
//                       was written off by the act of closing.
//   'paused' → 'frozen' Temporary. Out of the forecast until unfrozen.
//
// 'closed' is tested first: closing an expense that happens to be frozen
// should still read as closed.
export function lifecycleStatus(expense) {
  if (!expense) return null;
  if (expense.status === 'closed') return 'done';
  if (expense.status === 'paused') return 'frozen';
  return null;
}

// True when a closed expense must be skipped in EVERY month rather than
// just the ones past its end date.
//
// Closing through the UI always stamps an end date, and the ordinary range
// check then stops demands from the following month while leaving history
// intact — a month the expense was genuinely running still reports what it
// expected at the time. Rows closed without one (legacy data, or an API
// caller that sent only the status) have no such boundary, so the only safe
// reading is that they contribute nothing anywhere.
export function closedWithoutEnd(expense) {
  return !!expense && expense.status === 'closed' && !expense.endDate;
}

// Most recent rate-history entry effective at or before (year, month).
// Accepts `from` or `effectiveFrom` on each entry (mirrors utils.js precedence).
// Returns the entry or null.
export function rateAtMonth(history, year, month) {
  if (!history || !history.length) return null;
  const target = year * 12 + (month - 1);
  let best = null;
  for (const item of history) {
    const f = item.from || item.effectiveFrom;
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
// All money is rounded to agorot (2 decimal places) to avoid float drift.
export function aggregateExpenseMonth(expenses, allPayments, year, month) {
  const members = expenses || [];
  const ids = new Set(members.map(e => e.id));
  const inMonth = (allPayments || []).filter(
    p => ids.has(p.expenseId) && p.year === year && p.month === month
  );
  const perExpense = members.map(e => {
    const pays = inMonth.filter(p => p.expenseId === e.id);
    const expected = agorot(expectedForMonth(e, year, month));
    const actual = agorot(pays
      .filter(p => !p.frozen)
      .reduce((s, p) => s + (Number(p.amount) || 0), 0));
    return { expense: e, expected, actual, remaining: agorot(expected - actual), payments: pays };
  });
  const expected = agorot(perExpense.reduce((s, x) => s + x.expected, 0));
  const actual = agorot(perExpense.reduce((s, x) => s + x.actual, 0));
  const status = actual === 0
    ? (expected > 0 ? 'unpaid' : 'none')
    : actual >= expected ? 'paid' : 'partial';
  return { expected, actual, diff: agorot(actual - expected), status, payments: inMonth, perExpense };
}
