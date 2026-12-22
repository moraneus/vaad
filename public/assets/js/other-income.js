// Pure, dependency-free aggregation for building-level income
// ("הכנסות נוספות") — money the building receives that belongs to no
// apartment: supplier credits, roof-antenna rent, a let parking space.
//
// This file is shared VERBATIM in two places and must stay identical:
//   - public/assets/js/other-income.js       (browser client, via calc.js)
//   - demo/public/assets/js/other-income.js  (demo client)
//   - exercised directly by test/other-income.test.js (node:test)
//
// It has NO imports on purpose. utils.js transitively loads i18n.js, which
// touches `document` at module scope, so anything importing it cannot run
// under `node --test`. Same reasoning as fee-resolver.js and expense-series.js.

// Money is shekels-and-agorot. Independently-summed float totals drift by
// ~1e-15, which shows up as 0.30000000000000004 in a displayed total.
const agorot = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Parse a YYYY-MM-DD date to { year, month } WITHOUT going through Date().
//
// `new Date('2026-08-01')` parses as UTC midnight and then getFullYear() /
// getMonth() read it back in local time, so west of UTC that date reports as
// July 31 and lands in the wrong month. Reading the string directly is both
// timezone-proof and cheaper. Returns null for anything unparseable, so a
// malformed row is ignored rather than throwing.
export function parseYearMonth(iso) {
  if (typeof iso !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (!Number.isFinite(year) || month < 1 || month > 12) return null;
  return { year, month };
}

// A row's date, tolerating either the API's camelCase or a raw DB column.
function rowDate(row) {
  return row ? (row.receivedOn || row.received_on || null) : null;
}

// Rows received in a given (year, month). Order is preserved.
export function otherIncomeRowsForMonth(rows, year, month) {
  return (rows || []).filter(r => {
    const ym = parseYearMonth(rowDate(r));
    return !!ym && ym.year === year && ym.month === month;
  });
}

// Rows received in a given year, any month.
export function otherIncomeRowsForYear(rows, year) {
  return (rows || []).filter(r => {
    const ym = parseYearMonth(rowDate(r));
    return !!ym && ym.year === year;
  });
}

// Total received in a given (year, month), at agorot precision.
export function sumOtherIncomeForMonth(rows, year, month) {
  return agorot(
    otherIncomeRowsForMonth(rows, year, month)
      .reduce((s, r) => s + (Number(r.amount) || 0), 0)
  );
}

// Total received across a whole year, at agorot precision. Summed from the
// raw rows rather than from twelve rounded monthly figures, so the annual
// total can't drift from the sum of its parts.
export function sumOtherIncomeForYear(rows, year) {
  return agorot(
    otherIncomeRowsForYear(rows, year)
      .reduce((s, r) => s + (Number(r.amount) || 0), 0)
  );
}

// Distinct non-empty values of a free-text field, for the <datalist> that
// backs the category and payer inputs. Sorted Hebrew-first.
export function distinctValues(rows, field) {
  const seen = new Set();
  for (const r of rows || []) {
    const v = (r && r[field] != null) ? String(r[field]).trim() : '';
    if (v) seen.add(v);
  }
  return [...seen].sort((a, b) => a.localeCompare(b, 'he'));
}
