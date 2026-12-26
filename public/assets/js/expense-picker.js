// Pure filtering rules for the expense picker in the committee-log form.
// No imports on purpose, so it runs under `node --test` (see expense-series.js).
// Dates are read off the ISO string, never through Date(), so a timezone cannot
// move an expense across a month boundary.

const list = (a) => (Array.isArray(a) ? a : []);

// Months since year 0, or null for anything unparseable.
function monthIndex(iso) {
  const m = /^(\d{4})-(\d{2})/.exec(typeof iso === 'string' ? iso : '');
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return null;
  return Number(m[1]) * 12 + Number(m[2]) - 1;
}

// Decide by type, never by whether oneOffDate is set: the expense form submits
// that field for recurring expenses too, so they carry a leftover date.
const isOneOff = (e) => e.type === 'oneoff' || e.type === 'variable_monthly';

// The date an expense starts, for sorting and display.
export const expenseStart = (e) => (isOneOff(e) ? e.oneOffDate : (e.startDate || e.billDate)) || '';
export const expenseEnd = (e) => (isOneOff(e) ? '' : e.endDate) || '';

// The months an expense covers, as { from, to } inclusive. A one-off covers its
// own month. A recurring expense with no end date is still running, so it
// covers everything up to the current month (or its start, if that is later).
function period(e, today) {
  const from = monthIndex(expenseStart(e));
  if (from === null) return null;
  if (isOneOff(e)) return { from, to: from };
  return { from, to: Math.max(from, monthIndex(e.endDate) ?? monthIndex(today) ?? from) };
}

function covers(p, year, month) {
  if (!year && !month) return true;
  if (!p) return false;
  if (year && month) {
    const at = year * 12 + month - 1;
    return at >= p.from && at <= p.to;
  }
  if (year) return p.to >= year * 12 && p.from <= year * 12 + 11;
  // Month alone: that calendar month in any year the expense covers.
  for (let i = p.from; i <= p.to && i < p.from + 12; i += 1) if (i % 12 === month - 1) return true;
  return false;
}

// Every year any expense covers, newest first.
export function pickerYears(expenses, today) {
  const years = new Set();
  for (const e of list(expenses)) {
    const p = e && period(e, today);
    if (!p) continue;
    for (let y = Math.floor(p.from / 12); y <= Math.floor(p.to / 12); y += 1) years.add(y);
  }
  return [...years].sort((a, b) => b - a);
}

// Expenses matching every filter that is set, most recent first. `query` is
// split into words and all of them must appear, in any order, somewhere in the
// name, category, notes, supplier or amount. `contacts` supplies the supplier.
export function filterExpenses(expenses, { query = '', year = null, month = null, category = '' } = {}, { contacts = [], today = '' } = {}) {
  const words = String(query).toLowerCase().replace(/,/g, '').split(/\s+/).filter(Boolean);
  const suppliers = new Map(list(contacts).map((c) => [c.id, `${c.company || ''} ${c.name || ''}`]));
  return list(expenses)
    .filter((e) => {
      if (!e) return false;
      if (category && e.category !== category) return false;
      if (!covers(period(e, today), Number(year) || null, Number(month) || null)) return false;
      const text = [e.name, e.category, e.notes, suppliers.get(e.contactId), e.amount]
        .filter((v) => v != null).join(' ').toLowerCase();
      return words.every((w) => text.includes(w));
    })
    .map((e) => ({ e, date: expenseStart(e) }))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1
      : String(a.e.name || '').localeCompare(String(b.e.name || ''), 'he')))
    .map((x) => x.e);
}
