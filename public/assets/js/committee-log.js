// Pure, dependency-free date/scope rules for the committee log ("יומן ועד").
//
// This file is shared VERBATIM in four places and must stay byte-identical
// (test/committee-log.test.js enforces it):
//   - public/assets/js/committee-log.js            (browser client)
//   - demo/public/assets/js/committee-log.js       (demo client)
//   - functions/lib/committee-log-rules.js         (server, monthly email)
//   - demo/functions/lib/committee-log-rules.js    (demo server)
//
// It is exercised directly by test/committee-log.test.js (node:test).
//
// It is also used by the server-side email builder, which reads
// raw D1 rows (snake_case) while the browser gets the REST API (camelCase);
// every field accessor below accepts either shape.
//
// It has NO imports on purpose. utils.js transitively loads i18n.js, which
// touches `document` at module scope, so anything importing it cannot run
// under `node --test`. Same reasoning as expense-series.js and other-income.js.
//
// Dates are read off the ISO string and never through Date(): a negative local
// UTC offset would shift '2026-01-01' back to 2025-12-31 and move an item
// across a year boundary.

const doneOnOf = (i) => (i ? (i.doneOn || i.done_on || null) : null);
const targetOf = (i) => (i ? (i.targetDate || i.target_date || null) : null);
const publishedOf = (i) => !!(i && (i.includeInReport ?? i.include_in_report));

// Parse a YYYY-MM-DD (optionally followed by a time) into { year, month }.
// Null for anything unparseable, so a malformed row is ignored, never thrown on.
function parseYM(iso) {
  if (typeof iso !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
  if (!m) return null;
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  return { year: Number(m[1]), month };
}

// Normalise an ISO date (or datetime) to its YYYY-MM-DD day, or null.
const dayOf = (iso) => (parseYM(iso) ? iso.trim().slice(0, 10) : null);

const list = (items) => (Array.isArray(items) ? items : []);

// Done -> year completed; todo -> target year; undated todo -> null.
export function itemYear(item) {
  if (!item) return null;
  if (item.status === 'done') {
    const ym = parseYM(doneOnOf(item));
    return ym ? ym.year : null;
  }
  if (item.status === 'todo') {
    const ym = parseYM(targetOf(item));
    return ym ? ym.year : null;
  }
  return null;
}

// Done items completed within the period. `from`/`to` (inclusive ISO dates)
// win over year/month when both are present.
export function doneInPeriod(items, period) {
  const p = period || {};
  const useRange = !!(p.from && p.to);
  const from = useRange ? dayOf(p.from) : null;
  const to = useRange ? dayOf(p.to) : null;
  if (useRange && (!from || !to)) return []; // malformed bounds: narrow, never widen
  return list(items).filter((i) => {
    if (!i || i.status !== 'done') return false;
    const iso = doneOnOf(i);
    const ym = parseYM(iso);
    if (!ym) return false;
    if (useRange) {
      const day = dayOf(iso);
      return day >= from && day <= to;
    }
    if (ym.year !== p.year) return false;
    return p.month == null || ym.month === p.month;
  });
}

// Open work for a year: targeted at that year, or undated. The undated case is
// deliberate — open work must not vanish because the calendar turned over.
export function plannedForYear(items, year) {
  return list(items).filter((i) => {
    if (!i || i.status !== 'todo') return false;
    const y = itemYear(i);
    return y === null || y === year;
  });
}

// What a report of the given scope contains. A monthly report never carries
// planned work (the automatic monthly email must not announce future plans).
export function reportItems(items, scope) {
  const s = scope || {};
  if (s.kind === 'month') {
    // The monthly report fires unattended: a malformed scope must narrow to
    // nothing, never widen to the whole year.
    if (!Number.isInteger(s.month) || s.month < 1 || s.month > 12) return { done: [], planned: [] };
    return { done: doneInPeriod(items, { year: s.year, month: s.month }), planned: [] };
  }
  if (s.kind === 'year') {
    return { done: doneInPeriod(items, { year: s.year }), planned: plannedForYear(items, s.year) };
  }
  if (s.kind === 'range' && s.from && s.to) {
    const y1 = parseYM(s.from);
    const y2 = parseYM(s.to);
    if (!y1 || !y2) return { done: [], planned: [] };
    // Open work is not bounded by the reporting window: the year rule applies
    // for every year the range spans. Input order is preserved.
    const planned = list(items).filter((i) => {
      if (!i || i.status !== 'todo') return false;
      const y = itemYear(i);
      return y === null || (y >= y1.year && y <= y2.year);
    });
    return { done: doneInPeriod(items, { from: s.from, to: s.to }), planned };
  }
  return { done: [], planned: [] };
}

// Items the committee flagged for residents' reports.
export function publishedOnly(items) {
  return list(items).filter(publishedOf);
}

// ---------------------------------------------------------------------------
// Expense link ("יומן ועד" entry → הוצאה).
//
// An entry stores only `expense_id`. The expense, the payment and that
// payment's documents are re-resolved on every render — a live reference, not
// a snapshot — so a corrected amount or a renamed supplier is corrected
// everywhere and no stale copies exist. The cost, accepted when this was
// specified: an old diary entry can change after it was written.
//
// Documents attach in two places: to the expense itself (`document_links`, type
// 'expense' — a contract, a quote) and to a single payment
// (`expense_payment_documents` — that payment's invoice). The entry inherits
// both: everything on the expense, plus the documents of the ONE payment
// nearest the entry's own date, which also supplies the inherited date. Other
// payments' documents are not shown. An expense with no payments yet is a real
// case: no date, and only the expense's own documents.
//
// *** The documents returned here are ADMIN-ONLY, always — including for an
// entry published to residents. Expense paperwork carries supplier pricing and
// bank details, and publishing a diary entry must never publish an invoice as
// a side effect. No caller may put resolveExpenseLink() output into a tenant
// payload, a report or an email; the tenant projection in
// functions/api/committee-log.js does not even return `expense_id`, and the
// report builders deliberately never call this function. ***
// ---------------------------------------------------------------------------

const expenseIdOf = (i) => (i ? (i.expenseId || i.expense_id || null) : null);
const createdAtOf = (i) => (i ? (i.createdAt || i.created_at || null) : null);
const paidOnOf = (p) => (p ? (p.paidOn || p.paid_on || null) : null);
const paymentExpenseOf = (p) => (p ? (p.expenseId || p.expense_id || null) : null);

// Days since the epoch for a YYYY-MM-DD (or datetime), or null. Date.UTC over
// already-parsed integers is timezone-independent; new Date(string) is not,
// which is why nothing here goes through it.
function epochDay(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(typeof iso === 'string' ? iso.trim() : '');
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return Math.round(Date.UTC(year, month - 1, day) / 86400000);
}

// Compare two tuples element by element; first difference wins.
function cmpKey(a, b) {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

// The date an entry is "about": when the work was done, else when it was meant
// to be done, else when the entry was written. This is what picks the payment.
export function entryDate(item) {
  if (!item) return null;
  return dayOf(doneOnOf(item)) || dayOf(targetOf(item)) || dayOf(createdAtOf(item));
}

// The payment nearest the entry's date, out of the payments handed in (the
// caller filters by expense). Ties go to the EARLIER payment, then to the
// lower id, so the pick never depends on input order.
//
// A payment with no `paid_on` cannot be ranked by date, so it sorts after
// every dated one, by id. That keeps the "expense whose payments are all
// undated" case resolving to a payment — its documents still surface — rather
// than silently behaving like an expense with no payments at all.
export function nearestPayment(payments, item) {
  const target = epochDay(entryDate(item));
  let best = null;
  let bestKey = null;
  for (const p of list(payments)) {
    if (!p) continue;
    const day = epochDay(paidOnOf(p));
    const id = String(p.id == null ? '' : p.id);
    const key = (day === null || target === null)
      ? [1, 0, 0, id]
      : [0, Math.abs(day - target), day, id];
    if (bestKey === null || cmpKey(key, bestKey) < 0) {
      best = p;
      bestKey = key;
    }
  }
  return best;
}

// The diary fields an expense supplies: used for the entry opened from a new
// expense, and to fill the form when an expense is picked in it. The date is
// the expense's own (a recurring one's start), today if it has none; a future
// date makes it planned work instead of done. Never published by default: the
// expense name may be a supplier the committee does not want to announce. The
// expense's notes are not copied for the same reason.
export function draftFromExpense(expense, today) {
  const e = expense || {};
  // By type: the form submits a leftover oneOffDate for recurring expenses too.
  const oneOff = e.type === 'oneoff' || e.type === 'variable_monthly';
  const day = dayOf(oneOff ? e.oneOffDate : (e.startDate || e.billDate)) || today;
  const planned = day > today;
  return {
    title: String(e.name || '').trim().slice(0, 200),
    category: e.category || '',
    status: planned ? 'todo' : 'done',
    targetDate: planned ? day : null,
    doneOn: planned ? null : day,
    includeInReport: false,
    expenseId: e.id || null,
  };
}

// The completion date for an entry marked as done: the linked expense's own
// date when it has one that already passed, otherwise today. The entry records
// when the work happened, not when somebody ticked the button.
export function doneDateFor(expense, today) {
  return (expense && draftFromExpense(expense, today).doneOn) || today;
}

// Resolve an entry's expense link against the current caches. Returns null
// when the entry carries no link at all. `status`:
//   'linked'  — the expense exists; paidOn comes from its nearest payment
//               (null when there is none), documents from the expense itself
//               and from that payment.
//   'missing' — the expense is gone. The entry SURVIVES and says the link was
//               removed; a diary records what the committee did, and losing an
//               entry because an expense was tidied away is worse than a gap.
//
// `sources` is { expenses, payments, documents, contacts } in either the REST (camelCase)
// or the raw-row (snake_case) shape. Read the admin-only warning at the top of
// this block before using `documents`.
export function resolveExpenseLink(item, sources) {
  const expenseId = expenseIdOf(item);
  if (!expenseId) return null;
  const s = sources || {};
  const expense = list(s.expenses).find((e) => e && e.id === expenseId) || null;
  if (!expense) {
    return { expenseId, status: 'missing', expenseName: null, contact: null, paymentId: null, paidOn: null, documents: [] };
  }
  const payment = nearestPayment(
    list(s.payments).filter((p) => p && paymentExpenseOf(p) === expenseId),
    item,
  );
  const paymentId = payment ? (payment.id || null) : null;
  const documents = list(s.documents).filter((d) => d && list(d.links).some((l) => l && (
    (l.type === 'expense' && l.targetId === expenseId)
    || (paymentId !== null && l.type === 'expense_payment' && l.targetId === paymentId)
  )));
  return {
    expenseId,
    status: 'linked',
    expenseName: expense.name || null,
    contact: (expense.contactId && list(s.contacts).find((c) => c && c.id === expense.contactId)) || null,
    paymentId,
    paidOn: payment ? dayOf(paidOnOf(payment)) : null,
    documents,
  };
}
