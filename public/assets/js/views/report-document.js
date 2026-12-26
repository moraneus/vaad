// The exported report: a document built for paper, separate from the screen.
// It sits hidden at the end of the report view (print.css shows it and hides
// the screen version), so the button and Ctrl+P print the same thing.
//
// Residents can print it too. Nothing here may read free-text notes, supplier
// contacts, or the expense behind a committee-log entry.

import { esc, fmtCurrency, fmtDate, fmtMonth, todayISO } from '../utils.js';
import { t, monthName } from '../i18n.js';
import { axisTicks } from '../apartment-report.js';

const money = (n, exact) => esc(fmtCurrency(n, exact));
const short = (n) => money(n, Number.isInteger(n) ? false : undefined);
const dash = '<span class="rd-dim">—</span>';
const orDash = (n) => (n ? money(n) : dash);

export const apartmentLabel = (a) =>
  `<span style="white-space:nowrap"><strong>${esc(String(a.number))}</strong>${a.owner ? ` <span class="rd-dim">${esc(a.owner)}</span>` : ''}</span>`;

// What a payment or an open item is for.
export function itemLabel(it) {
  if (it.kind === 'fee') return t('reports.item.fee', { month: fmtMonth(it.year, it.month) });
  if (it.kind === 'infra') return t('reports.item.infra', { name: it.name });
  return t('reports.item.charge', { date: fmtDate(it.chargeDate) });
}

export function balanceText(outstanding) {
  if (outstanding > 0) return t('reports.apt.owes', { amount: fmtCurrency(outstanding) });
  if (outstanding < 0) return t('reports.apt.credit', { amount: fmtCurrency(-outstanding) });
  return t('reports.apt.settled');
}

const section = (title, body, note = '') => body ? `
  <section class="rd-section">
    <h2>${esc(title)}</h2>
    ${note ? `<p class="rd-note">${esc(note)}</p>` : ''}
    ${body}
  </section>` : '';

const table = (head, rows, foot = '', cls = '') => rows.length ? `
  <table class="rd-table ${cls}">
    <thead><tr>${head.map(([label, num]) => `<th${num ? ' class="num"' : ''}>${esc(label)}</th>`).join('')}</tr></thead>
    <tbody>${rows.join('')}</tbody>
    ${foot ? `<tfoot>${foot}</tfoot>` : ''}
  </table>` : '';

const tile = (label, value, hint, cls = '') => `
  <div class="rd-tile ${cls}">
    <div class="rd-tile__label">${esc(label)}</div>
    <div class="rd-tile__value">${esc(value)}</div>
    <div class="rd-tile__hint">${esc(hint)}</div>
  </div>`;

function monthsChart(months) {
  if (months.length < 2 || months.length > 24) return '';
  const ticks = axisTicks(Math.max(...months.flatMap(m => [m.incomeActual, m.actualExpenses])));
  const top = ticks[ticks.length - 1];
  if (!top) return '';
  const h = (v) => `${Math.max(0, (v / top) * 100).toFixed(2)}%`;
  return `
    <div class="rd-legend">
      <span><i class="rd-key rd-key--in"></i>${esc(t('dash.income'))}</span>
      <span><i class="rd-key rd-key--out"></i>${esc(t('dash.expenses'))}</span>
    </div>
    <div class="rd-chart">
      <div class="rd-chart__axis">${ticks.map(v => `<span style="bottom:${h(v)}">${money(v, false)}</span>`).join('')}</div>
      <div class="rd-chart__plot">
        ${ticks.map(v => `<i class="rd-chart__line" style="bottom:${h(v)}"></i>`).join('')}
        ${months.map(m => `
          <div class="rd-chart__month">
            <div class="rd-chart__bars">
              <i class="rd-key--in" style="height:${h(m.incomeActual)}"></i>
              <i class="rd-key--out" style="height:${h(m.actualExpenses)}"></i>
            </div>
            <span>${esc(monthName(m.month, true))}</span>
          </div>`).join('')}
      </div>
    </div>`;
}

const monthsTable = (d) => table(
  [[t('common.month')], [t('dash.income'), 1], [t('dash.expenses'), 1], [t('reports.actualBalance'), 1], [t('reports.col.cumulative'), 1]],
  d.months.map(m => `<tr><td>${esc(fmtMonth(m.year, m.month))}</td><td class="num">${orDash(m.incomeActual)}</td><td class="num">${orDash(m.actualExpenses)}</td><td class="num">${money(m.balance)}</td><td class="num">${money(m.cumulative)}</td></tr>`),
  `<tr><td>${esc(t('reports.totalLabel'))}</td><td class="num">${money(d.summary.incomeActual)}</td><td class="num">${money(d.summary.actualExpenses)}</td><td class="num">${money(d.summary.balance)}</td><td></td></tr>`);

function apartmentsTable({ rows, totals }) {
  return table(
    [[t('apt.col.number')], [t('reports.apt.feesDue'), 1], [t('reports.apt.feesPaid'), 1], [t('reports.apt.extrasDue'), 1], [t('reports.apt.extrasPaid'), 1], [t('reports.apt.paidTotal'), 1], [t('reports.apt.balance')]],
    rows.map(r => `
      <tr>
        <td>${apartmentLabel(r.apartment)}</td>
        <td class="num">${orDash(r.feesDue)}</td><td class="num">${orDash(r.feesPaid)}</td>
        <td class="num">${orDash(r.extrasDue)}</td><td class="num">${orDash(r.extrasPaid)}</td>
        <td class="num"><strong>${money(r.paid)}</strong></td>
        <td><span class="rd-pill ${r.outstanding > 0 ? 'rd-pill--owes' : 'rd-pill--ok'}">${r.outstanding > 0 ? '!' : '✓'} ${esc(balanceText(r.outstanding))}</span></td>
      </tr>`),
    `<tr><td>${esc(t('reports.totalLabel'))}</td>
      <td class="num">${money(totals.feesDue)}</td><td class="num">${money(totals.feesPaid)}</td>
      <td class="num">${money(totals.extrasDue)}</td><td class="num">${money(totals.extrasPaid)}</td>
      <td class="num">${money(totals.paid)}</td><td>${esc(t('reports.apt.totalDebt', { amount: fmtCurrency(totals.debt) }))}</td></tr>`);
}

// One grid per twelve months, so a long range still fits the page width.
function paymentGrid({ rows }, monthCount) {
  if (monthCount < 2 || !rows.length) return '';
  const grids = [];
  for (let at = 0; at < monthCount; at += 12) {
    const heads = rows[0].cells.slice(at, at + 12);
    const manyYears = heads[0].year !== heads[heads.length - 1].year || monthCount > 12;
    const cell = (c) => {
      if (c.state === 'none') return '<td></td>';
      if (c.state === 'future') return `<td class="rd-dim">·</td>`;
      if (c.state === 'unpaid') return `<td class="rd-cell--unpaid">✕</td>`;
      return `<td class="rd-cell--${c.state}">${short(c.paid)}${c.state === 'partial' ? `<small>${esc(t('reports.grid.of', { amount: fmtCurrency(c.expected) }))}</small>` : ''}</td>`;
    };
    grids.push(`
      <table class="rd-table rd-grid">
        <thead><tr><th>${esc(t('apt.col.number'))}</th>${heads.map(c => `<th>${esc(monthName(c.month, true))}${manyYears ? `<small>${c.year}</small>` : ''}</th>`).join('')}</tr></thead>
        <tbody>${rows.map(r => `<tr><td><strong>${esc(String(r.apartment.number))}</strong></td>${r.cells.slice(at, at + 12).map(cell).join('')}</tr>`).join('')}</tbody>
      </table>`);
  }
  return `${grids.join('')}
    <div class="rd-legend">
      <span><i class="rd-swatch rd-cell--paid"></i>${esc(t('income.legend.paid'))}</span>
      <span><i class="rd-swatch rd-cell--partial"></i>${esc(t('income.legend.partial'))}</span>
      <span><i class="rd-swatch rd-cell--unpaid">✕</i>${esc(t('income.legend.unpaid'))}</span>
    </div>`;
}

const debts = ({ rows }) => rows.filter(r => r.debt).map(r => `
  <div class="rd-debt">
    <div class="rd-debt__head"><span>${esc(t('apt.col.number'))} ${apartmentLabel(r.apartment)}</span><strong>${money(r.outstanding)}</strong></div>
    <ul>
      ${r.debt.items.map(i => `<li><span>${esc(itemLabel(i))}</span><span>${money(i.amount)}</span></li>`).join('')}
      ${Math.abs(r.debt.offset) >= 0.01 ? `<li><span>${esc(t('reports.debt.offset'))}</span><span>${money(r.debt.offset)}</span></li>` : ''}
    </ul>
  </div>`).join('');

function paymentsTable({ rows }, single) {
  const all = rows.flatMap(r => (single ? r.payments : r.extras).map(p => ({ ...p, apartment: r.apartment })));
  return table(
    [[t('apt.col.number')], [t('reports.pay.for')], [t('reports.pay.date')], [t('common.amount'), 1]],
    all.map(p => `<tr><td>${apartmentLabel(p.apartment)}</td><td>${esc(itemLabel(p))}</td><td>${p.paidOn ? esc(fmtDate(p.paidOn)) : dash}</td><td class="num">${money(p.amount)}</td></tr>`));
}

function categories(cats, sum) {
  if (!cats.length || !(sum > 0)) return '';
  const max = cats[0][1];
  return `<div class="rd-cats">${cats.map(([name, amount]) => `
    <div class="rd-cat">
      <span>${esc(name)}</span>
      <span class="rd-cat__track"><i style="width:${Math.max(0, (amount / max) * 100).toFixed(2)}%"></i></span>
      <span class="num">${money(amount)}</span>
      <span class="num rd-dim">${((amount / sum) * 100).toFixed(1)}%</span>
    </div>`).join('')}</div>`;
}

const expensesTable = (d) => table(
  [[t('common.name')], [t('common.category')], [t('reports.pay.date')], [t('common.amount'), 1]],
  d.expenses.map(e => `<tr><td>${esc(e.name)}</td><td>${esc(e.category || '—')}</td><td>${e.count > 1 ? esc(t('reports.expense.payments', { n: e.count })) : e.paidOn ? esc(fmtDate(e.paidOn)) : dash}</td><td class="num">${money(e.amount)}</td></tr>`),
  `<tr><td colspan="3">${esc(t('reports.totalLabel'))}</td><td class="num">${money(d.summary.actualExpenses)}</td></tr>`);

const openExpensesTable = (d) => table(
  [[t('common.name')], [t('common.category')], [t('common.amount'), 1]],
  d.openExpenses.map(e => `<tr><td>${esc(e.name)}</td><td>${esc(e.category || '—')}</td><td class="num">${money(e.amount)}</td></tr>`));

const otherIncomeTable = (d) => table(
  [[t('common.date')], [t('common.category')], [t('common.amount'), 1]],
  d.otherIncome.map(r => `<tr><td>${esc(fmtDate(r.receivedOn))}</td><td>${esc(r.category || '—')}</td><td class="num">${money(r.amount)}</td></tr>`));

const workTable = (items, dateOf) => table(
  [[t('common.date')], [t('reports.work.what')], [t('common.category')]],
  items.map(i => `<tr><td class="rd-nowrap">${dateOf(i) ? esc(fmtDate(dateOf(i))) : dash}</td><td><strong>${esc(i.title)}</strong>${i.reportNote ? `<div class="rd-dim rd-pre">${esc(i.reportNote)}</div>` : ''}</td><td>${esc(i.category || '—')}</td></tr>`));

// d: { title, period, periodEnd, modeLabel, building, address, summary, months,
//      cumulative, apartments, expenses, openExpenses, categories, otherIncome, committee }
export function reportDocument(d) {
  const single = d.months.length === 1;
  const { totals } = d.apartments;
  const rate = totals.due > 0 ? Math.round((totals.paid / totals.due) * 100) : null;
  return `
    <article class="report-doc" style="display:none">
      <header class="rd-head">
        <div>
          <div class="rd-head__kind">${esc(d.title)}</div>
          <h1>${esc(d.building)}</h1>
          ${d.address ? `<div>${esc(d.address)}</div>` : ''}
        </div>
        <div class="rd-head__period">
          <strong>${esc(d.period)}</strong>
          <span>${esc(t('reports.doc.generated', { date: fmtDate(todayISO()) }))}</span>
          <span>${esc(d.modeLabel)}</span>
        </div>
      </header>

      <div class="rd-tiles">
        ${tile(t('dash.income'), fmtCurrency(d.summary.incomeActual), t('reports.expectedShort', { amount: fmtCurrency(d.summary.incomeExpected) }))}
        ${tile(t('dash.expenses'), fmtCurrency(d.summary.actualExpenses), t('reports.expectedShort', { amount: fmtCurrency(d.summary.expectedExpenses) }))}
        ${tile(t('reports.actualBalance'), fmtCurrency(d.summary.balance), t('reports.actualBalanceMonthlyHint'))}
        ${tile(t('reports.doc.bank'), fmtCurrency(d.cumulative), t('reports.endOf', { month: d.periodEnd }))}
        ${tile(t('reports.doc.collection'), rate === null ? '—' : `${rate}%`, t('reports.doc.collectionHint', { paid: fmtCurrency(totals.paid), due: fmtCurrency(totals.due) }))}
        ${tile(t('reports.doc.debt'), fmtCurrency(totals.debt), totals.debtors ? t('reports.doc.debtors', { n: totals.debtors, all: d.apartments.rows.length }) : t('reports.doc.noDebt'), totals.debt > 0 ? 'rd-tile--alert' : '')}
      </div>

      ${section(t('reports.apt.heading'), apartmentsTable(d.apartments), t('reports.apt.note', { month: d.periodEnd }))}
      ${section(t('reports.debt.heading'), debts(d.apartments))}
      ${section(t('reports.grid.heading'), paymentGrid(d.apartments, d.months.length))}
      ${section(t(single ? 'reports.pay.heading' : 'reports.pay.extrasHeading'), paymentsTable(d.apartments, single))}
      ${single ? '' : section(t('reports.byMonth'), monthsChart(d.months) + monthsTable(d))}
      ${section(t('reports.byCategory'), categories(d.categories, d.summary.actualExpenses))}
      ${section(t('reports.expensesDetail'), expensesTable(d))}
      ${section(t('reports.doc.openExpenses'), openExpensesTable(d))}
      ${section(t('income.other.title'), otherIncomeTable(d))}
      ${section(t('reports.committee.done'), workTable(d.committee.done, i => i.doneOn))}
      ${section(t('reports.committee.planned'), workTable(d.committee.planned, i => i.targetDate))}

      <footer class="rd-foot">${esc(t('reports.doc.footer'))}</footer>
    </article>`;
}
