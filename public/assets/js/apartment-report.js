// What each apartment was charged, paid and still owes, for the reports.
// Shared by the screen, the printed report and the CSV so all three agree.
//
// No imports on purpose, so it runs under `node --test` (see expense-series.js).
// The caller passes the data and the two fee rules from calc.js. Dates are read
// off the ISO string, never through Date(), so a timezone cannot move a payment
// into another month.
//
// Residents receive the same report as the admin: never return the free-text
// `notes` of a charge, a demand or a payment from here.

const list = (a) => (Array.isArray(a) ? a : []);
const agorot = (n) => Math.round((Number(n) || 0) * 100) / 100;
const total = (rows, pick) => agorot(rows.reduce((s, r) => s + (Number(pick(r)) || 0), 0));

const indexOf = (year, month) => year * 12 + month - 1;
const monthAt = (i) => ({ year: Math.floor(i / 12), month: (i % 12) + 1 });

function monthIndex(iso) {
  const m = /^(\d{4})-(\d{2})/.exec(typeof iso === 'string' ? iso : '');
  return m ? indexOf(Number(m[1]), Number(m[2])) : null;
}

// ctx: {
//   apartments, months: [{year, month}] (consecutive), today: 'YYYY-MM-DD',
//   openingDate, payments, adjustments, adjustmentPayments,
//   infraExpenses, infraDemands, infraPayments,
//   statusOf(aptId, year, month) -> { expected, paid }   (apartmentMonthStatus)
//   outstandingOf(aptId, year, month) -> number          (apartmentOutstanding)
// }
export function apartmentReport(ctx) {
  const months = list(ctx.months);
  if (!months.length) return { rows: [], totals: emptyTotals() };
  const first = indexOf(months[0].year, months[0].month);
  const last = indexOf(months[months.length - 1].year, months[months.length - 1].month);
  const now = monthIndex(ctx.today);
  const opening = ctx.openingDate || null;
  const inPeriod = (iso) => { const i = monthIndex(iso); return i !== null && i >= first && i <= last; };
  const counts = (iso) => !!iso && (!opening || iso >= opening);
  const infraById = new Map(list(ctx.infraExpenses).map(e => [e.id, e]));

  const rows = list(ctx.apartments).map(apt => {
    const cells = months.map(({ year, month }) => {
      const st = ctx.statusOf(apt.id, year, month);
      const expected = agorot(st.expected);
      const paid = agorot(st.paid);
      const future = indexOf(year, month) > now;
      const state = paid > 0 ? (paid >= expected ? 'paid' : 'partial')
        : expected <= 0 ? 'none' : future ? 'future' : 'unpaid';
      return { year, month, expected, paid, future, state };
    });

    const charges = list(ctx.adjustments).filter(a => a.apartmentId === apt.id && counts(a.effectiveDate));
    const demands = list(ctx.infraDemands)
      .filter(d => d.apartmentId === apt.id)
      .map(d => ({ ...d, date: infraById.get(d.expenseId)?.expenseDate, name: infraById.get(d.expenseId)?.name || '' }))
      .filter(d => counts(d.date));

    // Money received in the period, by the date it arrived (fees: by the month
    // they pay for, as everywhere else in the reports).
    const chargeById = new Map(list(ctx.adjustments).filter(a => a.apartmentId === apt.id).map(a => [a.id, a]));
    const demandById = new Map(list(ctx.infraDemands).filter(d => d.apartmentId === apt.id).map(d => [d.id, d]));
    const fees = list(ctx.payments)
      .filter(p => p.apartmentId === apt.id && indexOf(p.year, p.month) >= first && indexOf(p.year, p.month) <= last)
      .map(p => ({ kind: 'fee', year: p.year, month: p.month, amount: agorot(p.amount), paidOn: p.paidOn || null, method: p.method || '' }));
    const extras = [
      ...list(ctx.adjustmentPayments)
        .filter(p => chargeById.has(p.adjustmentId) && inPeriod(p.paidOn))
        .map(p => ({ kind: 'charge', chargeDate: chargeById.get(p.adjustmentId).effectiveDate, amount: agorot(p.amount), paidOn: p.paidOn, method: p.method || '' })),
      ...list(ctx.infraPayments)
        .filter(p => demandById.has(p.demandId) && inPeriod(p.paidOn))
        .map(p => ({ kind: 'infra', name: infraById.get(demandById.get(p.demandId).expenseId)?.name || '', amount: agorot(p.amount), paidOn: p.paidOn, method: p.method || '' })),
    ].sort((a, b) => (a.paidOn < b.paidOn ? -1 : a.paidOn > b.paidOn ? 1 : 0));

    const feesDue = total(cells.filter(c => !c.future), c => c.expected);
    const feesPaid = total(cells, c => c.paid);
    const extrasDue = agorot(
      total(charges.filter(a => inPeriod(a.effectiveDate)), a => (a.kind === 'credit' ? -a.amount : a.amount))
      + total(demands.filter(d => inPeriod(d.date)), d => d.amount));
    const extrasPaid = total(extras, p => p.amount);
    const outstanding = agorot(ctx.outstandingOf(apt.id, months[months.length - 1].year, months[months.length - 1].month));

    return {
      apartment: apt, cells, payments: [...fees, ...extras], extras,
      feesDue, feesPaid, extrasDue, extrasPaid,
      due: agorot(feesDue + extrasDue), paid: agorot(feesPaid + extrasPaid),
      outstanding,
      debt: outstanding > 0 ? openItems(ctx, apt, { charges, demands, last: Math.min(last, now), cutoff: last, first, outstanding }) : null,
    };
  });

  return {
    rows,
    totals: {
      feesDue: total(rows, r => r.feesDue), feesPaid: total(rows, r => r.feesPaid),
      extrasDue: total(rows, r => r.extrasDue), extrasPaid: total(rows, r => r.extrasPaid),
      due: total(rows, r => r.due), paid: total(rows, r => r.paid),
      debt: total(rows, r => Math.max(0, r.outstanding)),
      credit: total(rows, r => Math.max(0, -r.outstanding)),
      debtors: rows.filter(r => r.outstanding > 0).length,
    },
  };
}

// What a debt consists of. `offset` is whatever reduces it (credits, months
// paid in excess), so items + offset always add up to `outstanding`.
function openItems(ctx, apt, { charges, demands, last, cutoff, first, outstanding }) {
  const items = [];
  const start = Math.max(...[ctx.openingDate, apt.activeFrom].map(monthIndex).filter(i => i !== null), last - 600);
  const from = ctx.openingDate || apt.activeFrom ? start : first;
  for (let i = from; i <= last; i++) {
    const { year, month } = monthAt(i);
    const st = ctx.statusOf(apt.id, year, month);
    const open = agorot(st.expected - st.paid);
    if (open > 0) items.push({ kind: 'fee', year, month, amount: open });
  }
  const paidFor = (rows, key, id) => total(list(rows).filter(p => p[key] === id), p => p.amount);
  for (const a of charges) {
    if (a.kind !== 'charge' || monthIndex(a.effectiveDate) > cutoff) continue;
    const open = agorot(a.amount - paidFor(ctx.adjustmentPayments, 'adjustmentId', a.id));
    if (open > 0) items.push({ kind: 'charge', chargeDate: a.effectiveDate, amount: open });
  }
  for (const d of demands) {
    if (monthIndex(d.date) > cutoff) continue;
    const open = agorot(d.amount - paidFor(ctx.infraPayments, 'demandId', d.id));
    if (open > 0) items.push({ kind: 'infra', name: d.name, amount: open });
  }
  return { items, offset: agorot(outstanding - total(items, i => i.amount)) };
}

const emptyTotals = () => ({ feesDue: 0, feesPaid: 0, extrasDue: 0, extrasPaid: 0, due: 0, paid: 0, debt: 0, credit: 0, debtors: 0 });

// A round axis top for a bar chart, and its ticks: 0 / half / top.
export function axisTicks(max) {
  if (!(max > 0)) return [0];
  const pow = 10 ** Math.floor(Math.log10(max));
  const top = [1, 2, 4, 5, 8, 10].map(k => k * pow).find(v => v >= max);
  return [0, top / 2, top];
}
