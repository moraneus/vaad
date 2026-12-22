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
