// Reports — monthly / yearly / custom range · cash flow vs accounting · CSV / PDF print

import {
  getApartments, getPayments, getSettings, getCommitteeLog, getAdjustments, getAdjustmentPayments,
  getInfrastructureExpenses, getInfrastructureDemands, getInfrastructurePayments, getOtherIncome,
} from '../store.js';
import { reportItems, publishedOnly } from '../committee-log.js';
import { fmtCurrency, esc, fmtDate, fmtMonth, downloadBlob, todayISO } from '../utils.js';
import { t, monthName } from '../i18n.js';
import { monthSummary, yearSummary, rangeSummary, aggregateByCategory, cumulativeBalance, knownYears, apartmentMonthStatus, apartmentOutstanding } from '../calc.js';
import { apartmentReport } from '../apartment-report.js';
import { otherIncomeRowsForMonth } from '../other-income.js';
import { reportDocument, apartmentLabel, balanceText, itemLabel } from './report-document.js';
import { setHTML, renderPageHeader, Icon } from '../ui.js';

let scope = 'monthly';
let curYear = new Date().getFullYear();
let curMonth = new Date().getMonth() + 1;
let mode = 'cash';
// Custom-range scope state. Defaults to the current quarter (3-months back
// through today) on first activation.
let rangeFrom = null;
let rangeTo = null;

export function renderReports() {
  const main = document.getElementById('app-main');
  const years = knownYears();
  if (!years.includes(curYear)) curYear = years[0] || new Date().getFullYear();

  setHTML(main, `
    ${renderPageHeader({
      title: t('reports.title'),
      subtitle: t('reports.subtitle'),
      actions: `
        <button class="btn" id="export-csv">${Icon.download} ${esc(t('common.exportCsv'))}</button>
        <button class="btn btn--primary" id="print-pdf">${Icon.print} ${esc(t('common.exportPdf'))}</button>
      `,
    })}

    <div class="toolbar" style="gap:6px; flex-wrap:nowrap; overflow-x:auto">
      <select class="select" id="r-scope" style="width:auto">
        <option value="monthly" ${scope === 'monthly' ? 'selected' : ''}>${esc(t('reports.scope.monthly'))}</option>
        <option value="yearly"  ${scope === 'yearly'  ? 'selected' : ''}>${esc(t('reports.scope.yearly'))}</option>
        <option value="range"   ${scope === 'range'   ? 'selected' : ''}>${esc(t('income.export.preset.custom'))}</option>
      </select>
      <select class="select" id="year" style="width:110px; display:${scope === 'range' ? 'none' : 'inline-block'}">
        ${years.map(y => `<option ${y === curYear ? 'selected' : ''} value="${y}">${y}</option>`).join('')}
      </select>
      <select class="select" id="month" style="width:140px; display:${scope === 'monthly' ? 'inline-block' : 'none'}">
        ${Array.from({ length: 12 }, (_, i) => `<option ${i + 1 === curMonth ? 'selected' : ''} value="${i + 1}">${monthName(i + 1)}</option>`).join('')}
      </select>
      <input class="input" id="r-from" type="date" value="${esc(rangeFrom || '')}" style="width:140px; display:${scope === 'range' ? 'inline-block' : 'none'}" title="${esc(t('exp.filter.from'))}" />
      <input class="input" id="r-to" type="date" value="${esc(rangeTo || '')}" style="width:140px; display:${scope === 'range' ? 'inline-block' : 'none'}" title="${esc(t('exp.filter.to'))}" />
      <div class="spacer"></div>
      <div class="segmented">
        <button class="segmented__opt ${mode==='cash'?'segmented__opt--active':''}" data-mode="cash"
                title="${esc(t('reports.cash.tooltip'))}">${esc(t('reports.cash'))}</button>
        <button class="segmented__opt ${mode==='accounting'?'segmented__opt--active':''}" data-mode="accounting"
                title="${esc(t('reports.accounting.tooltip'))}">${esc(t('reports.accounting'))}</button>
        <span class="muted" style="margin-inline-start:6px; font-size:14px; cursor:help"
              title="${esc(t('reports.modes.tooltip'))}">${Icon.info || 'ⓘ'}</span>
      </div>
    </div>

    <div id="report-body"></div>
  `);

  // Single scope dropdown — switching to 'range' seeds default dates if the
  // admin hasn't picked any yet (last 3 months through today).
  document.getElementById('r-scope').addEventListener('change', (e) => {
    scope = e.target.value;
    if (scope === 'range' && (!rangeFrom || !rangeTo)) {
      const today = new Date();
      const back = new Date(today); back.setMonth(today.getMonth() - 2); back.setDate(1);
      rangeFrom = `${back.getFullYear()}-${String(back.getMonth() + 1).padStart(2, '0')}-01`;
      rangeTo = todayISO();
    }
    renderReports();
  });
  document.querySelectorAll('[data-mode]').forEach(b => b.addEventListener('click', () => { mode = b.dataset.mode; renderReports(); }));
  document.getElementById('year').addEventListener('change', (e) => { curYear = Number(e.target.value); renderReports(); });
  document.getElementById('month').addEventListener('change', (e) => { curMonth = Number(e.target.value); renderReports(); });
  document.getElementById('r-from')?.addEventListener('change', (e) => { rangeFrom = e.target.value || null; renderReports(); });
  document.getElementById('r-to')?.addEventListener('change', (e) => { rangeTo = e.target.value || null; renderReports(); });
  document.getElementById('print-pdf').addEventListener('click', printReport);
  document.getElementById('export-csv').addEventListener('click', exportCSV);

  if (scope === 'monthly') renderMonthlyReport();
  else if (scope === 'yearly') renderYearlyReport();
  else renderRangeReport();
}

// Committee-log block shared by every report surface. Only published items
// are rendered (an admin's cache holds everything, and what the admin prints
// must equal what residents received). Scope rules, including "a monthly
// report never lists planned work", live in reportItems. The internal
// `details` field is deliberately never read here.
function renderCommitteeBlock(reportScope) {
  const { done, planned } = reportItems(publishedOnly(getCommitteeLog()), reportScope);
  if (!done.length && !planned.length) return '';
  const row = (it, date) => `
    <li style="margin-bottom:8px">
      <strong>${esc(it.title)}</strong>
      ${it.category ? `<span class="badge">${esc(it.category)}</span>` : ''}
      ${date ? `<span class="muted" style="font-size:12px">${esc(fmtDate(date))}</span>` : ''}
      ${it.reportNote ? `<div class="muted" style="white-space:pre-wrap; font-size:13px">${esc(it.reportNote)}</div>` : ''}
    </li>`;
  const half = (key, list, dateOf) => list.length ? `
    <h4 style="margin:8px 0 4px">${esc(t(key))}</h4>
    <ul style="margin:0; padding-inline-start:20px">${list.map(it => row(it, dateOf(it))).join('')}</ul>` : '';
  return `
    <div class="card" style="break-inside:avoid-page">
      <div class="card__header"><h3 class="card__title">${esc(t('reports.committee.heading'))}</h3></div>
      <div style="padding:0 16px 12px">
        ${half('reports.committee.done', done, it => it.doneOn)}
        ${half('reports.committee.planned', planned, it => it.targetDate)}
      </div>
    </div>`;
}

// Per-apartment charges, payments and open debt for a run of months.
function apartmentsFor(months) {
  return apartmentReport({
    apartments: getApartments(), months, today: todayISO(),
    openingDate: getSettings().openingBalanceDate,
    payments: getPayments(),
    adjustments: getAdjustments(), adjustmentPayments: getAdjustmentPayments(),
    infraExpenses: getInfrastructureExpenses(), infraDemands: getInfrastructureDemands(), infraPayments: getInfrastructurePayments(),
    statusOf: apartmentMonthStatus, outstandingOf: apartmentOutstanding,
  });
}

function renderApartmentsCard({ rows, totals }) {
  if (!rows.length) return '';
  return `
    <div class="card card--padless" style="margin-bottom:18px">
      <div class="card__header"><h3 class="card__title">${esc(t('reports.apt.heading'))}</h3></div>
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>${esc(t('apt.col.number'))}</th>
              <th class="num">${esc(t('reports.apt.feesDue'))}</th>
              <th class="num">${esc(t('reports.apt.feesPaid'))}</th>
              <th class="num">${esc(t('reports.apt.extrasDue'))}</th>
              <th class="num">${esc(t('reports.apt.extrasPaid'))}</th>
              <th class="num">${esc(t('reports.apt.paidTotal'))}</th>
              <th>${esc(t('reports.apt.balance'))}</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map(r => `
              <tr>
                <td>${apartmentLabel(r.apartment)}</td>
                <td class="num muted">${fmtCurrency(r.feesDue)}</td>
                <td class="num">${fmtCurrency(r.feesPaid)}</td>
                <td class="num muted">${r.extrasDue ? fmtCurrency(r.extrasDue) : '—'}</td>
                <td class="num">${r.extrasPaid ? fmtCurrency(r.extrasPaid) : '—'}</td>
                <td class="num"><strong>${fmtCurrency(r.paid)}</strong></td>
                <td>
                  <span class="badge ${r.outstanding > 0 ? 'badge--danger' : 'badge--success'}">${esc(balanceText(r.outstanding))}</span>
                  ${r.debt ? `<div class="muted" style="font-size:12px; margin-top:4px">${r.debt.items.map(i => `${esc(itemLabel(i))}: ${fmtCurrency(i.amount)}`).join('<br>')}</div>` : ''}
                </td>
              </tr>`).join('')}
          </tbody>
          <tfoot>
            <tr>
              <td>${esc(t('reports.totalLabel'))}</td>
              <td class="num">${fmtCurrency(totals.feesDue)}</td>
              <td class="num">${fmtCurrency(totals.feesPaid)}</td>
              <td class="num">${fmtCurrency(totals.extrasDue)}</td>
              <td class="num">${fmtCurrency(totals.extrasPaid)}</td>
              <td class="num">${fmtCurrency(totals.paid)}</td>
              <td>${esc(t('reports.apt.totalDebt', { amount: fmtCurrency(totals.debt) }))}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>`;
}

// Title and period of the report on screen, for the document and the file name.
function reportHeading() {
  if (scope === 'monthly') return { title: t('reports.monthly'), period: fmtMonth(curYear, curMonth) };
  if (scope === 'yearly') return { title: t('reports.yearly'), period: String(curYear) };
  return { title: t('reports.doc.range'), period: `${fmtDate(rangeFrom)} – ${fmtDate(rangeTo)}` };
}

function buildDocument(summary, committeeScope, apartments) {
  const settings = getSettings();
  const today = todayISO();
  const isPast = (m) => `${m.year}-${String(m.month).padStart(2, '0')}` <= today.slice(0, 7);
  const reached = summary.months.filter(isPast);
  const end = reached[reached.length - 1] || summary.months[summary.months.length - 1];

  // Bills entered one by one under the same name (bank fees, electricity) read
  // as one line.
  const lineOf = (e) => `${e.name}\n${e.category || ''}`;
  const spent = new Map();
  for (const it of summary.months.flatMap(m => m.actualExpenseList)) {
    const row = spent.get(lineOf(it.expense)) || { name: it.expense.name, category: it.expense.category, amount: 0, count: 0, paidOn: null };
    row.amount += it.amount;
    row.count += 1;
    row.paidOn = it.payment?.paidOn || null;
    spent.set(lineOf(it.expense), row);
  }
  // Due and not yet paid in full. Only in cash mode: the accounting view spreads
  // annual bills over the year, which is not something that waits for payment.
  const open = new Map();
  for (const m of mode === 'cash' ? reached : []) {
    for (const it of m.expectedExpenseList) {
      const paid = m.actualExpenseList.filter(p => p.expense.id === it.expense.id).reduce((s, p) => s + p.amount, 0);
      if (it.amount - paid < 0.01) continue;
      const row = open.get(lineOf(it.expense)) || { name: it.expense.name, category: it.expense.category, amount: 0 };
      row.amount += it.amount - paid;
      open.set(lineOf(it.expense), row);
    }
  }
  const byAmount = (map) => [...map.values()].sort((a, b) => b.amount - a.amount);

  return reportDocument({
    ...reportHeading(),
    periodEnd: fmtMonth(end.year, end.month),
    modeLabel: mode === 'cash' ? t('reports.cash') : t('reports.accounting'),
    building: settings.buildingName || t('building.default'),
    address: settings.buildingAddress || '',
    summary, apartments,
    cumulative: cumulativeBalance(end.year, end.month),
    months: summary.months.map(m => ({ ...m, cumulative: cumulativeBalance(m.year, m.month) })),
    expenses: byAmount(spent),
    openExpenses: byAmount(open),
    categories: aggregateByCategory(summary.months.flatMap(m => m.actualExpenseList)),
    otherIncome: summary.months.flatMap(m => otherIncomeRowsForMonth(getOtherIncome(), m.year, m.month)),
    committee: reportItems(publishedOnly(getCommitteeLog()), committeeScope),
  });
}

// The browser offers the page title as the PDF's file name.
function printReport() {
  const before = document.title;
  const { title, period } = reportHeading();
  document.title = `${title} ${period} - ${getSettings().buildingName || t('building.default')}`;
  window.addEventListener('afterprint', () => { document.title = before; }, { once: true });
  window.print();
}

function renderMonthlyReport() {
  const body = document.getElementById('report-body');
  const ms = monthSummary(curYear, curMonth, mode);
  const apartments = apartmentsFor([ms]);
  const cum = cumulativeBalance(curYear, curMonth);
  // Build a per-expense map of expected & actual amounts for this month
  const perExpense = new Map();
  for (const it of ms.expectedExpenseList) {
    perExpense.set(it.expense.id, { expense: it.expense, expected: it.amount, actual: 0, mode: it.mode });
  }
  for (const it of ms.actualExpenseList) {
    const existing = perExpense.get(it.expense.id);
    if (existing) existing.actual += it.amount;
    else perExpense.set(it.expense.id, { expense: it.expense, expected: 0, actual: it.amount });
  }
  // Per-row "expected" displayed in the report = REMAINING to pay, not the
  // original budget. Aligns with the in_progress / done model: once an expense
  // is paid in full, nothing should appear in the "expected" column for it.
  for (const row of perExpense.values()) {
    row.remaining = Math.max(0, row.expected - row.actual);
  }
  const expenseRows = [...perExpense.values()].sort((a, b) => (b.actual + b.remaining) - (a.actual + a.remaining));
  const totalRemaining = expenseRows.reduce((s, it) => s + it.remaining, 0);
  const totalActual = expenseRows.reduce((s, it) => s + it.actual, 0);
  // "Scope" = combined value for execution percentage. Capped so over-budget
  // rows don't push the percentage above 100.
  const totalScope = expenseRows.reduce((s, it) => s + Math.max(it.actual, it.expected), 0);
  const incomeCollectionPct = ms.incomeExpected > 0 ? Math.round((ms.incomeActual / ms.incomeExpected) * 100) : 0;
  const expenseExecPct = totalScope > 0 ? Math.round((totalActual / totalScope) * 100) : (totalActual > 0 ? 100 : 0);

  // Category aggregation — actual only (since that's the real spend)
  const cats = aggregateByCategory(ms.actualExpenseList);

  setHTML(body, `
    <div class="screen-only">
    <div class="callout">${esc(t('reports.note.future'))}</div>

    <div class="stats-grid">
      <div class="stat stat--success">
        <div class="stat__label">${esc(t('dash.income'))} · ${esc(t('reports.expectedActual.short'))}</div>
        <div class="stat__value">${fmtCurrency(ms.incomeActual)}</div>
        <div class="stat__hint">${esc(t('reports.expectedShort', { amount: fmtCurrency(ms.incomeExpected) }))}</div>
        <div class="progress" style="margin-top:6px"><div class="progress__bar progress__bar--success" style="width:${Math.min(100, incomeCollectionPct)}%"></div></div>
        <div class="stat__hint">${esc(t('reports.collectionPct', { pct: incomeCollectionPct }))}</div>
      </div>
      <div class="stat stat--danger">
        <div class="stat__label">${esc(t('dash.expenses'))} · ${esc(t('reports.expectedActual.short'))}</div>
        <div class="stat__value">${fmtCurrency(totalActual)}</div>
        <div class="stat__hint">${esc(t('reports.remainingShort', { amount: fmtCurrency(totalRemaining) }))}</div>
        <div class="progress" style="margin-top:6px"><div class="progress__bar progress__bar--danger" style="width:${Math.min(100, expenseExecPct)}%"></div></div>
        <div class="stat__hint">${esc(t('reports.executionPct', { pct: expenseExecPct }))}</div>
      </div>
      <div class="stat ${ms.balance >= 0 ? '' : 'stat--danger'}">
        <div class="stat__label">${esc(t('reports.actualBalance'))}</div>
        <div class="stat__value">${fmtCurrency(ms.balance)}</div>
        <div class="stat__hint">${esc(t('reports.actualBalanceMonthlyHint'))}</div>
        <div class="stat__hint">${esc(t('reports.expectedBalance'))}: ${fmtCurrency(ms.expectedBalance)}</div>
      </div>
      <div class="stat stat--accent">
        <div class="stat__label">${esc(t('reports.cumulative'))}</div>
        <div class="stat__value">${fmtCurrency(cum)}</div>
        <div class="stat__hint">${esc(t('reports.cumulativeHint'))}</div>
        <div class="stat__hint muted">${esc(t('reports.endOf', { month: fmtMonth(curYear, curMonth) }))}</div>
      </div>
    </div>

    ${renderApartmentsCard(apartments)}

    <div class="card card--padless" style="margin-bottom:18px">
      <div class="card__header"><h3 class="card__title">${esc(t('reports.byExpense'))}</h3></div>
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>${esc(t('common.name'))}</th>
              <th>${esc(t('common.category'))}</th>
              <th>${esc(t('exp.col.type'))}</th>
              <th class="num">${esc(t('reports.col.expected'))}</th>
              <th class="num">${esc(t('reports.col.actual'))}</th>
              <th>${esc(t('common.status'))}</th>
            </tr>
          </thead>
          <tbody>
            ${expenseRows.length === 0 ? `<tr><td colspan="6" class="muted" style="text-align:center; padding:24px">${esc(t('reports.noExpenses'))}</td></tr>` : expenseRows.map(it => {
              // Two-state status aligned with the in_progress/done model.
              const isDone = it.actual > 0 && it.actual >= it.expected;
              const status = isDone
                ? `<span class="badge badge--success">${Icon.check} ${esc(t('exp.status.done'))}</span>`
                : `<span class="badge badge--warning">${esc(t('exp.status.in_progress'))}</span>`;
              return `
                <tr>
                  <td>${esc(it.expense.name)}</td>
                  <td>${esc(it.expense.category || '—')}</td>
                  <td>${esc(t('exp.type.' + (it.expense.subtype || it.expense.type || 'oneoff')))}</td>
                  <td class="num muted">${it.remaining > 0 ? fmtCurrency(it.remaining, mode === 'accounting') : '—'}</td>
                  <td class="num text-success">${it.actual > 0 ? fmtCurrency(it.actual, mode === 'accounting') : '—'}</td>
                  <td>${status}</td>
                </tr>
              `;
            }).join('')}
          </tbody>
          <tfoot>
            <tr>
              <td colspan="3">${esc(t('reports.totalLabel'))}</td>
              <td class="num">${fmtCurrency(totalRemaining)}</td>
              <td class="num">${fmtCurrency(totalActual)}</td>
              <td></td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>

    ${cats.length ? `
      <div class="card card--padless">
        <div class="card__header"><h3 class="card__title">${esc(t('reports.byCategory'))} · ${esc(t('reports.col.actual'))}</h3></div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>${esc(t('common.category'))}</th><th class="num">${esc(t('common.amount'))}</th><th class="num">${esc(t('reports.col.percent'))}</th></tr></thead>
            <tbody>
              ${cats.map(([c, amt]) => `
                <tr>
                  <td>${esc(c)}</td>
                  <td class="num">${fmtCurrency(amt)}</td>
                  <td class="num">${totalActual > 0 ? ((amt / totalActual) * 100).toFixed(1) : '0'}%</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    ` : ''}

    ${renderCommitteeBlock({ kind: 'month', year: curYear, month: curMonth })}
    </div>
    ${buildDocument({ ...ms, months: [ms] }, { kind: 'month', year: curYear, month: curMonth }, apartments)}
  `);
}

function renderYearlyReport() {
  const body = document.getElementById('report-body');
  const ys = yearSummary(curYear, mode);
  const apartments = apartmentsFor(ys.months);
  // Categories: actual spend only
  const allCats = new Map();
  for (const ms of ys.months) {
    for (const it of (ms.actualExpenseList || [])) {
      const c = it.expense.category || '—';
      allCats.set(c, (allCats.get(c) || 0) + it.amount);
    }
  }
  const cats = [...allCats.entries()].sort((a, b) => b[1] - a[1]);
  const incomeCollectionPct = ys.incomeExpected > 0 ? Math.round((ys.incomeActual / ys.incomeExpected) * 100) : 0;
  const expenseExecPct = ys.expectedExpenses > 0 ? Math.round((ys.actualExpenses / ys.expectedExpenses) * 100) : (ys.actualExpenses > 0 ? 100 : 0);

  setHTML(body, `
    <div class="screen-only">
    <div class="callout">${esc(t('reports.note.future'))}</div>

    <div class="stats-grid">
      <div class="stat stat--success">
        <div class="stat__label">${esc(t('reports.yearIncome'))} · ${esc(t('reports.expectedActual.short'))}</div>
        <div class="stat__value">${fmtCurrency(ys.incomeActual)}</div>
        <div class="stat__hint">${esc(t('reports.expectedShort', { amount: fmtCurrency(ys.incomeExpected) }))}</div>
        <div class="progress" style="margin-top:6px"><div class="progress__bar progress__bar--success" style="width:${Math.min(100, incomeCollectionPct)}%"></div></div>
        <div class="stat__hint">${esc(t('reports.collectionPct', { pct: incomeCollectionPct }))}</div>
      </div>
      <div class="stat stat--danger">
        <div class="stat__label">${esc(t('reports.yearExpenses'))} · ${esc(t('reports.expectedActual.short'))}</div>
        <div class="stat__value">${fmtCurrency(ys.actualExpenses)}</div>
        <div class="stat__hint">${esc(t('reports.expectedShort', { amount: fmtCurrency(ys.expectedExpenses) }))}</div>
        <div class="progress" style="margin-top:6px"><div class="progress__bar progress__bar--danger" style="width:${Math.min(100, expenseExecPct)}%"></div></div>
        <div class="stat__hint">${esc(t('reports.executionPct', { pct: expenseExecPct }))}</div>
      </div>
      <div class="stat ${ys.balance >= 0 ? '' : 'stat--danger'}">
        <div class="stat__label">${esc(t('reports.actualBalance'))}</div>
        <div class="stat__value">${fmtCurrency(ys.balance)}</div>
        <div class="stat__hint">${esc(t('reports.actualBalanceMonthlyHint'))}</div>
        <div class="stat__hint">${esc(t('reports.expectedBalance'))}: ${fmtCurrency(ys.expectedBalance)}</div>
      </div>
      <div class="stat stat--accent">
        <div class="stat__label">${esc(t('reports.endYearBalance'))}</div>
        <div class="stat__value">${fmtCurrency(cumulativeBalance(curYear, 12))}</div>
        <div class="stat__hint">${esc(t('reports.endYearHint'))}</div>
      </div>
    </div>

    ${renderApartmentsCard(apartments)}

    <div class="card card--padless" style="margin-bottom:18px">
      <div class="card__header"><h3 class="card__title">${esc(t('reports.byMonth'))}</h3></div>
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th rowspan="2">${esc(t('common.month'))}</th>
              <th class="num" colspan="2">${esc(t('dash.income'))}</th>
              <th class="num" colspan="2">${esc(t('dash.expenses'))}</th>
              <th class="num" rowspan="2">${esc(t('reports.actualBalance'))}</th>
              <th class="num" rowspan="2">${esc(t('reports.col.cumulative'))}</th>
            </tr>
            <tr>
              <th class="num" style="font-size:11px; font-weight:500">${esc(t('reports.col.expected'))}</th>
              <th class="num" style="font-size:11px; font-weight:500">${esc(t('reports.col.actual'))}</th>
              <th class="num" style="font-size:11px; font-weight:500">${esc(t('reports.col.expected'))}</th>
              <th class="num" style="font-size:11px; font-weight:500">${esc(t('reports.col.actual'))}</th>
            </tr>
          </thead>
          <tbody>
            ${ys.months.map((ms, i) => {
              const cum = cumulativeBalance(curYear, i + 1);
              return `
                <tr>
                  <td>${monthName(i + 1)}</td>
                  <td class="num muted">${fmtCurrency(ms.incomeExpected)}</td>
                  <td class="num text-success">${fmtCurrency(ms.incomeActual)}</td>
                  <td class="num muted">${fmtCurrency(ms.expectedExpenses)}</td>
                  <td class="num text-danger">${fmtCurrency(ms.actualExpenses)}</td>
                  <td class="num ${ms.balance >= 0 ? 'text-success' : 'text-danger'}">${fmtCurrency(ms.balance)}</td>
                  <td class="num">${fmtCurrency(cum)}</td>
                </tr>
              `;
            }).join('')}
          </tbody>
          <tfoot>
            <tr>
              <td>${esc(t('reports.totalLabel'))}</td>
              <td class="num">${fmtCurrency(ys.incomeExpected)}</td>
              <td class="num">${fmtCurrency(ys.incomeActual)}</td>
              <td class="num">${fmtCurrency(ys.expectedExpenses)}</td>
              <td class="num">${fmtCurrency(ys.actualExpenses)}</td>
              <td class="num ${ys.balance >= 0 ? 'text-success' : 'text-danger'}">${fmtCurrency(ys.balance)}</td>
              <td></td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>

    ${cats.length ? `
      <div class="card card--padless">
        <div class="card__header"><h3 class="card__title">${esc(t('reports.byCategory'))}</h3></div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>${esc(t('common.category'))}</th><th class="num">${esc(t('common.amount'))}</th><th class="num">${esc(t('reports.col.percent'))}</th></tr></thead>
            <tbody>
              ${cats.map(([c, amt]) => `
                <tr>
                  <td>${esc(c)}</td>
                  <td class="num">${fmtCurrency(amt)}</td>
                  <td class="num">${ys.expenses > 0 ? ((amt / ys.expenses) * 100).toFixed(1) : '0'}%</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    ` : ''}

    ${renderCommitteeBlock({ kind: 'year', year: curYear })}
    </div>
    ${buildDocument(ys, { kind: 'year', year: curYear }, apartments)}
  `);
}

// Custom-range report — same shape as the yearly report but bounded by the
// admin-picked [from..to] window. Shows top-line stats, a per-month
// breakdown, and a per-category actual-spend table.
function renderRangeReport() {
  const body = document.getElementById('report-body');
  if (!rangeFrom || !rangeTo) {
    setHTML(body, `<div class="callout callout--warning">${esc(t('reports.range.pickDates'))}</div>`);
    return;
  }
  const f = new Date(rangeFrom);
  const tt = new Date(rangeTo);
  if (isNaN(f.getTime()) || isNaN(tt.getTime()) || f.getTime() > tt.getTime()) {
    setHTML(body, `<div class="callout callout--warning">${esc(t('income.export.invalidRange'))}</div>`);
    return;
  }
  const rs = rangeSummary(rangeFrom, rangeTo, mode);
  const apartments = apartmentsFor(rs.months);
  const allCats = new Map();
  for (const ms of rs.months) {
    for (const it of (ms.actualExpenseList || [])) {
      const c = it.expense.category || '—';
      allCats.set(c, (allCats.get(c) || 0) + it.amount);
    }
  }
  const cats = [...allCats.entries()].sort((a, b) => b[1] - a[1]);
  const incomeCollectionPct = rs.incomeExpected > 0 ? Math.round((rs.incomeActual / rs.incomeExpected) * 100) : 0;
  const expenseExecPct = rs.expectedExpenses > 0 ? Math.round((rs.actualExpenses / rs.expectedExpenses) * 100) : (rs.actualExpenses > 0 ? 100 : 0);

  setHTML(body, `
    <div class="screen-only">
    <div class="callout">${esc(t('reports.range.headline', { from: fmtDate(rangeFrom), to: fmtDate(rangeTo), n: rs.months.length }))}</div>

    <div class="stats-grid">
      <div class="stat stat--success">
        <div class="stat__label">${esc(t('reports.yearIncome'))} · ${esc(t('reports.expectedActual.short'))}</div>
        <div class="stat__value">${fmtCurrency(rs.incomeActual)}</div>
        <div class="stat__hint">${esc(t('reports.expectedShort', { amount: fmtCurrency(rs.incomeExpected) }))}</div>
        <div class="progress" style="margin-top:6px"><div class="progress__bar progress__bar--success" style="width:${Math.min(100, incomeCollectionPct)}%"></div></div>
        <div class="stat__hint">${esc(t('reports.collectionPct', { pct: incomeCollectionPct }))}</div>
      </div>
      <div class="stat stat--danger">
        <div class="stat__label">${esc(t('reports.yearExpenses'))} · ${esc(t('reports.expectedActual.short'))}</div>
        <div class="stat__value">${fmtCurrency(rs.actualExpenses)}</div>
        <div class="stat__hint">${esc(t('reports.expectedShort', { amount: fmtCurrency(rs.expectedExpenses) }))}</div>
        <div class="progress" style="margin-top:6px"><div class="progress__bar progress__bar--danger" style="width:${Math.min(100, expenseExecPct)}%"></div></div>
        <div class="stat__hint">${esc(t('reports.executionPct', { pct: expenseExecPct }))}</div>
      </div>
      <div class="stat ${rs.balance >= 0 ? '' : 'stat--danger'}">
        <div class="stat__label">${esc(t('reports.actualBalance'))}</div>
        <div class="stat__value">${fmtCurrency(rs.balance)}</div>
        <div class="stat__hint">${esc(t('reports.expectedBalance'))}: ${fmtCurrency(rs.expectedBalance)}</div>
      </div>
    </div>

    ${renderApartmentsCard(apartments)}

    <div class="card card--padless" style="margin-bottom:18px">
      <div class="card__header"><h3 class="card__title">${esc(t('reports.byMonth'))}</h3></div>
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th rowspan="2">${esc(t('common.month'))}</th>
              <th class="num" colspan="2">${esc(t('dash.income'))}</th>
              <th class="num" colspan="2">${esc(t('dash.expenses'))}</th>
              <th class="num" rowspan="2">${esc(t('reports.actualBalance'))}</th>
              <th class="num" rowspan="2">${esc(t('reports.col.cumulative'))}</th>
            </tr>
            <tr>
              <th class="num" style="font-size:11px; font-weight:500">${esc(t('reports.col.expected'))}</th>
              <th class="num" style="font-size:11px; font-weight:500">${esc(t('reports.col.actual'))}</th>
              <th class="num" style="font-size:11px; font-weight:500">${esc(t('reports.col.expected'))}</th>
              <th class="num" style="font-size:11px; font-weight:500">${esc(t('reports.col.actual'))}</th>
            </tr>
          </thead>
          <tbody>
            ${rs.months.map((ms) => `
              <tr>
                <td>${monthName(ms.month)} ${ms.year}</td>
                <td class="num muted">${fmtCurrency(ms.incomeExpected)}</td>
                <td class="num text-success">${fmtCurrency(ms.incomeActual)}</td>
                <td class="num muted">${fmtCurrency(ms.expectedExpenses)}</td>
                <td class="num text-danger">${fmtCurrency(ms.actualExpenses)}</td>
                <td class="num ${ms.balance >= 0 ? 'text-success' : 'text-danger'}">${fmtCurrency(ms.balance)}</td>
                <td class="num">${fmtCurrency(cumulativeBalance(ms.year, ms.month))}</td>
              </tr>
            `).join('')}
          </tbody>
          <tfoot>
            <tr>
              <td>${esc(t('reports.totalLabel'))}</td>
              <td class="num">${fmtCurrency(rs.incomeExpected)}</td>
              <td class="num">${fmtCurrency(rs.incomeActual)}</td>
              <td class="num">${fmtCurrency(rs.expectedExpenses)}</td>
              <td class="num">${fmtCurrency(rs.actualExpenses)}</td>
              <td class="num ${rs.balance >= 0 ? 'text-success' : 'text-danger'}">${fmtCurrency(rs.balance)}</td>
              <td></td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>

    ${cats.length ? `
      <div class="card card--padless">
        <div class="card__header"><h3 class="card__title">${esc(t('reports.byCategory'))}</h3></div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>${esc(t('common.category'))}</th><th class="num">${esc(t('common.amount'))}</th><th class="num">${esc(t('reports.col.percent'))}</th></tr></thead>
            <tbody>
              ${cats.map(([c, amt]) => `
                <tr>
                  <td>${esc(c)}</td>
                  <td class="num">${fmtCurrency(amt)}</td>
                  <td class="num">${rs.expenses > 0 ? ((amt / rs.expenses) * 100).toFixed(1) : '0'}%</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    ` : ''}

    ${renderCommitteeBlock({ kind: 'range', from: rangeFrom, to: rangeTo })}
    </div>
    ${buildDocument(rs, { kind: 'range', from: rangeFrom, to: rangeTo }, apartments)}
  `);
}

function modeLabel(m) {
  return m === 'monthly' ? t('reports.calcMonthly') :
         m === 'annual-12' ? t('reports.calcAnnual12') :
         t('reports.calcOneoff');
}

function exportCSV() {
  const settings = getSettings();
  const buildingName = settings.buildingName || t('building.default');
  const BOM = '﻿';
  let csv = '';
  let filename = '';

  if (scope === 'monthly') {
    const ms = monthSummary(curYear, curMonth, mode);
    filename = t('reports.export.monthly', { ym: `${curYear}-${String(curMonth).padStart(2, '0')}`, mode });
    csv += `${t('reports.monthly')},${fmtMonth(curYear, curMonth)}\n`;
    csv += `Building,${quote(buildingName)}\n`;
    csv += `Mode,${mode === 'cash' ? t('reports.cash') : t('reports.accounting')}\n\n`;
    csv += `${t('reports.incomeExpectedLabel')},${agorot(ms.incomeExpected)}\n`;
    csv += `${t('reports.incomeActualLabel')},${agorot(ms.incomeActual)}\n`;
    csv += `${t('reports.expectedExpenses')},${agorot(ms.expectedExpenses)}\n`;
    csv += `${t('reports.expenseActualLabel')},${agorot(ms.actualExpenses)}\n`;
    csv += `${t('reports.expectedBalance')},${agorot(ms.expectedBalance)}\n`;
    csv += `${t('reports.actualBalance')},${agorot(ms.balance)}\n\n`;
    // Per-expense expected vs actual
    const perExp = new Map();
    for (const it of ms.expectedExpenseList) perExp.set(it.expense.id, { e: it.expense, expected: it.amount, actual: 0 });
    for (const it of ms.actualExpenseList) {
      const r = perExp.get(it.expense.id);
      if (r) r.actual += it.amount;
      else perExp.set(it.expense.id, { e: it.expense, expected: 0, actual: it.amount });
    }
    csv += `${t('common.name')},${t('common.category')},${t('exp.col.type')},${t('reports.col.expected')},${t('reports.col.actual')}\n`;
    for (const r of perExp.values()) {
      csv += `${quote(r.e.name)},${quote(r.e.category || '')},${t('exp.type.' + (r.e.subtype || r.e.type || 'oneoff'))},${r.expected.toFixed(2)},${r.actual.toFixed(2)}\n`;
    }
  } else if (scope === 'range' && rangeFrom && rangeTo) {
    // Custom-range export — same column layout as the yearly CSV but bounded
    // by the picked from..to dates. Each row carries (year + month) so the
    // file remains useful when the range spans multiple calendar years.
    const rs = rangeSummary(rangeFrom, rangeTo, mode);
    filename = t('reports.export.range', { from: rangeFrom, to: rangeTo, mode });
    csv += `${t('income.export.preset.custom')},${rangeFrom} → ${rangeTo}\n`;
    csv += `Building,${quote(buildingName)}\n`;
    csv += `Mode,${mode === 'cash' ? t('reports.cash') : t('reports.accounting')}\n\n`;
    csv += `${t('common.month')},${t('reports.incomeExpectedLabel')},${t('reports.incomeActualLabel')},${t('reports.expectedExpenses')},${t('reports.expenseActualLabel')},${t('reports.actualBalance')},${t('reports.col.cumulative')}\n`;
    for (const ms of rs.months) {
      csv += `${monthName(ms.month)} ${ms.year},${agorot(ms.incomeExpected)},${agorot(ms.incomeActual)},${agorot(ms.expectedExpenses)},${agorot(ms.actualExpenses)},${agorot(ms.balance)},${agorot(cumulativeBalance(ms.year, ms.month))}\n`;
    }
    csv += `${t('reports.totalLabel')},${agorot(rs.incomeExpected)},${agorot(rs.incomeActual)},${agorot(rs.expectedExpenses)},${agorot(rs.actualExpenses)},${agorot(rs.balance)},\n`;
  } else {
    const ys = yearSummary(curYear, mode);
    filename = t('reports.export.yearly', { year: curYear, mode });
    csv += `${t('reports.yearly')},${curYear}\n`;
    csv += `Building,${quote(buildingName)}\n`;
    csv += `Mode,${mode === 'cash' ? t('reports.cash') : t('reports.accounting')}\n\n`;
    csv += `${t('common.month')},${t('reports.incomeExpectedLabel')},${t('reports.incomeActualLabel')},${t('reports.expectedExpenses')},${t('reports.expenseActualLabel')},${t('reports.actualBalance')},${t('reports.col.cumulative')}\n`;
    for (let i = 0; i < 12; i++) {
      const ms = ys.months[i];
      csv += `${monthName(i + 1)},${agorot(ms.incomeExpected)},${agorot(ms.incomeActual)},${agorot(ms.expectedExpenses)},${agorot(ms.actualExpenses)},${agorot(ms.balance)},${agorot(cumulativeBalance(curYear, i + 1))}\n`;
    }
    csv += `${t('reports.totalLabel')},${agorot(ys.incomeExpected)},${agorot(ys.incomeActual)},${agorot(ys.expectedExpenses)},${agorot(ys.actualExpenses)},${agorot(ys.balance)},\n`;
  }
  csv += apartmentsCSV();
  downloadBlob(new Blob([BOM + csv], { type: 'text/csv;charset=utf-8' }), filename);
}

function apartmentsCSV() {
  const months = scope === 'monthly' ? [{ year: curYear, month: curMonth }]
    : scope === 'yearly' ? Array.from({ length: 12 }, (_, i) => ({ year: curYear, month: i + 1 }))
    : rangeFrom && rangeTo ? rangeSummary(rangeFrom, rangeTo, mode).months : [];
  const { rows, totals } = apartmentsFor(months);
  if (!rows.length) return '';
  const line = (cells) => cells.map(quote).join(',') + '\n';
  const amounts = (r) => [r.feesDue, r.feesPaid, r.extrasDue, r.extrasPaid, r.paid];
  return '\n' + line([t('reports.apt.heading')])
    + line([t('apt.col.number'), t('apt.col.owner'), t('reports.apt.feesDue'), t('reports.apt.feesPaid'), t('reports.apt.extrasDue'), t('reports.apt.extrasPaid'), t('reports.apt.paidTotal'), t('reports.apt.debt'), t('reports.apt.creditCol'), t('reports.apt.debtFor')])
    + rows.map(r => line([r.apartment.number, r.apartment.owner || '', ...amounts(r), Math.max(0, r.outstanding), Math.max(0, -r.outstanding),
      (r.debt?.items || []).map(i => `${itemLabel(i)}: ${i.amount}`).join(' | ')])).join('')
    + line([t('reports.totalLabel'), '', ...amounts(totals), totals.debt, totals.credit, '']);
}

// Summed floats drift (127.93000000000029); a spreadsheet should not show it.
const agorot = (n) => Math.round((Number(n) || 0) * 100) / 100;

function quote(s) {
  if (s == null) return '';
  const str = String(s);
  if (str.includes(',') || str.includes('"') || str.includes('\n')) return `"${str.replace(/"/g, '""')}"`;
  return str;
}
