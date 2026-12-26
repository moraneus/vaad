// Committee log ("יומן ועד") — admin-only.
//
// The committee's private record of maintenance work done and planned. This
// screen is the handout for the annual committee meeting, so it shows EVERY
// item regardless of publish state and it prints. Which items residents see is
// decided per row by the publish toggle (the reports screen applies it).

import {
  getCommitteeLog, getSettings, upsertCommitteeItem, deleteCommitteeItem,
  getExpenses, getExpensePayments, getDocuments, getContacts, isCommitteeExpenseLinkAvailable,
} from '../store.js';
import { availableYears } from '../calc.js';
import { plannedForYear, doneInPeriod, resolveExpenseLink, draftFromExpense, doneDateFor } from '../committee-log.js';
import { distinctValues } from '../other-income.js';
import { filterExpenses, pickerYears, expenseStart, expenseEnd } from '../expense-picker.js';
import { esc, fmtDate, fmtCurrency, todayISO } from '../utils.js';
import { t, monthName } from '../i18n.js';
import { api } from '../api.js';
import { setHTML, renderPageHeader, renderEmpty, openModal, confirmDialog, toast, requireAdmin, Icon } from '../ui.js';

let filterYear = new Date().getFullYear();

// The caches the expense link resolves against. Re-read on every render: the
// link is a live reference, so a corrected amount or a renamed supplier shows
// up here without the diary entry being touched.
const linkSources = () => ({
  expenses: getExpenses() || [],
  payments: getExpensePayments() || [],
  documents: getDocuments() || [],
  contacts: getContacts() || [],
});

const contactName = (e) => {
  const c = e.contactId && (getContacts() || []).find(x => x.id === e.contactId);
  return c ? (c.company || c.name || '') : '';
};

// Several expenses share a name (the same supplier, year after year), so the
// picker shows what tells them apart: type, period, amount and supplier.
function expenseMeta(e) {
  const when = [expenseStart(e), expenseEnd(e)].filter(Boolean).map(fmtDate).join('–');
  return [t(`exp.type.${e.subtype || e.type}`), when, fmtCurrency(e.amount), contactName(e)].filter(Boolean).join(' · ');
}
const expenseLabel = (e) => `${e.name || e.id} · ${expenseMeta(e)}`;

// Fills `host` with the expense picker. The choice lives in a hidden
// `expenseId` input, so the form reads it like any other field. The search
// panel stays closed until asked for, to keep the form short.
// `onPick(expense)` runs when the admin chooses one, not for the initial value.
function mountExpensePicker(host, initialId, onPick) {
  const expenses = getExpenses() || [];
  const today = todayISO();
  const option = (value, label) => `<option value="${esc(value)}">${esc(label)}</option>`;
  setHTML(host, `
    <input type="hidden" name="expenseId" />
    <div class="hstack" style="gap:8px; flex-wrap:wrap; align-items:center">
      <span id="cl-exp-current" style="flex:1; min-width:180px"></span>
      <button type="button" class="btn btn--sm" id="cl-exp-toggle" aria-expanded="false" aria-controls="cl-exp-panel"></button>
      <button type="button" class="btn btn--sm" id="cl-exp-clear">${esc(t('committee.expense.clear'))}</button>
    </div>
    <div id="cl-exp-panel" hidden style="border:1px solid var(--c-border); border-radius:8px; padding:10px; margin-top:8px">
      <input class="input" type="search" id="cl-exp-q" autocomplete="off" placeholder="${esc(t('committee.expense.search'))}" aria-label="${esc(t('committee.expense.search'))}" />
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(110px, 1fr)); gap:8px; margin-top:8px">
        <select class="select" id="cl-exp-year" aria-label="${esc(t('common.year'))}">
          ${option('', t('common.allYears'))}${pickerYears(expenses, today).map(y => option(y, y)).join('')}
        </select>
        <select class="select" id="cl-exp-month" aria-label="${esc(t('common.month'))}">
          ${option('', t('exp.filter.allMonths'))}${Array.from({ length: 12 }, (_, i) => option(i + 1, monthName(i + 1))).join('')}
        </select>
        <select class="select" id="cl-exp-cat" aria-label="${esc(t('committee.field.category'))}">
          ${option('', t('common.allCategories'))}${distinctValues(expenses, 'category').map(c => option(c, c)).join('')}
        </select>
      </div>
      <div class="muted" id="cl-exp-count" aria-live="polite" style="font-size:12px; margin:8px 0 4px"></div>
      <div class="vstack" id="cl-exp-results" style="gap:4px; max-height:240px; overflow-y:auto"></div>
    </div>
  `);
  const $ = (id) => host.querySelector('#cl-exp-' + id);
  const value = host.querySelector('[name="expenseId"]');

  const setOpen = (open) => {
    $('panel').hidden = !open;
    $('toggle').setAttribute('aria-expanded', String(open));
    if (open) { renderResults(); $('q').focus(); }
  };
  const select = (id) => {
    const e = expenses.find(x => x.id === id);
    value.value = e ? e.id : '';
    $('current').textContent = e ? expenseLabel(e) : t('committee.field.expense.none');
    $('current').className = e ? '' : 'muted';
    $('toggle').textContent = t(e ? 'committee.expense.change' : 'committee.expense.choose');
    $('clear').style.display = e ? '' : 'none'; // .btn sets display, which beats [hidden]
  };
  const renderResults = () => {
    const found = filterExpenses(expenses, {
      query: $('q').value, year: $('year').value, month: $('month').value, category: $('cat').value,
    }, { contacts: getContacts() || [], today });
    $('count').textContent = found.length
      ? t('committee.expense.count', { n: found.length, total: expenses.length })
      : t('committee.expense.noMatch');
    setHTML($('results'), found.map(e => `
      <button type="button" class="btn" data-pick="${esc(e.id)}" ${e.id === value.value ? 'aria-current="true"' : ''}
              style="display:block; width:100%; height:auto; flex-shrink:0; text-align:start; white-space:normal; padding:8px 10px">
        <strong>${esc(e.name || e.id)}</strong>${e.category ? ` <span class="badge">${esc(e.category)}</span>` : ''}
        <span class="muted" style="display:block; font-size:12px; font-weight:400">${esc(expenseMeta(e))}</span>
      </button>`).join(''));
  };

  $('toggle').addEventListener('click', () => setOpen($('panel').hidden));
  $('clear').addEventListener('click', () => { select(''); setOpen(false); $('toggle').focus(); });
  $('q').addEventListener('input', renderResults);
  // Enter picks the only match; it must never submit the surrounding form.
  $('q').addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    const rows = $('results').querySelectorAll('[data-pick]');
    if (rows.length === 1) rows[0].click();
  });
  for (const id of ['year', 'month', 'cat']) $(id).addEventListener('change', renderResults);
  $('results').addEventListener('click', (ev) => {
    const row = ev.target.closest('[data-pick]');
    if (!row) return;
    select(row.dataset.pick);
    onPick(expenses.find(x => x.id === row.dataset.pick));
    setOpen(false);
    $('toggle').focus();
  });
  select(initialId);
}

// Planned: soonest target first, undated last. Done: most recent first.
const byTarget = (a, b) => {
  if (!a.targetDate && !b.targetDate) return 0;
  if (!a.targetDate) return 1;
  if (!b.targetDate) return -1;
  return a.targetDate < b.targetDate ? -1 : a.targetDate > b.targetDate ? 1 : 0;
};
const byDoneDesc = (a, b) => (a.doneOn < b.doneOn ? 1 : a.doneOn > b.doneOn ? -1 : 0);

export function renderCommittee() {
  const main = document.getElementById('app-main');
  const all = getCommitteeLog() || [];
  const years = availableYears().slice().sort((a, b) => b - a);
  if (!years.includes(filterYear)) years.unshift(filterYear);

  const planned = plannedForYear(all, filterYear).sort(byTarget);
  const done = doneInPeriod(all, { year: filterYear }).sort(byDoneDesc);
  const settings = getSettings() || {};

  const section = (titleKey, rows) => rows.length === 0 ? '' : `
    <h2 style="font-size:16px; margin:18px 0 8px">${esc(t(titleKey))} (${rows.length})</h2>
    <div class="vstack" style="gap:10px">${rows.map(renderRow).join('')}</div>
  `;

  setHTML(main, `
    ${renderPageHeader({
      title: t('nav.committee'),
      actions: `
        <button class="btn" id="cl-print">${esc(t('committee.print'))}</button>
        <button class="btn btn--primary" id="cl-add">${Icon.plus} ${esc(t('committee.add'))}</button>
      `,
    })}

    <div class="print-header" style="display:none">
      <h1>${esc(t('nav.committee'))} · ${filterYear}</h1>
      <div class="meta">${esc(settings.buildingName || t('building.default'))} · ${esc(fmtDate(todayISO()))}</div>
    </div>

    <div class="toolbar">
      <select class="select" id="cl-year" style="width:120px" aria-label="${esc(t('common.year'))}">
        ${years.map(y => `<option value="${y}" ${y === filterYear ? 'selected' : ''}>${y}</option>`).join('')}
      </select>
    </div>

    ${planned.length + done.length === 0 ? renderEmpty({
      title: t('committee.empty'),
      action: `<button class="btn btn--primary" id="cl-add-empty">${Icon.plus} ${esc(t('committee.add'))}</button>`,
    }) : `
      ${section('committee.section.planned', planned)}
      ${section('committee.section.done', done)}
    `}
  `);

  document.getElementById('cl-year').addEventListener('change', (e) => { filterYear = Number(e.target.value); renderCommittee(); });
  document.getElementById('cl-print').addEventListener('click', () => window.print());
  document.getElementById('cl-add')?.addEventListener('click', () => openItemDialog());
  document.getElementById('cl-add-empty')?.addEventListener('click', () => openItemDialog());

  const find = (id) => (getCommitteeLog() || []).find(x => x.id === id);
  // The PUT endpoint takes the FULL item (400 without a title), so every
  // per-row action spreads the whole object rather than sending a patch.
  const save = async (item, msgKey) => {
    // The server validates expenseId, so a row action must not re-send a link
    // to an expense that is no longer there (a cache that went stale when the
    // expense was deleted) — that would turn "mark as done" into a 400.
    const known = getExpenses() || [];
    if (item.expenseId && !known.some(e => e.id === item.expenseId)) item = { ...item, expenseId: null };
    try { await upsertCommitteeItem(item); if (msgKey) toast(t(msgKey), 'success'); renderCommittee(); }
    catch (err) { toast(err.message || t('common.error'), 'danger'); renderCommittee(); }
  };

  document.querySelectorAll('[data-act="cl-edit"]').forEach(b => b.addEventListener('click', () => {
    const it = find(b.dataset.id); if (it) openItemDialog(it);
  }));
  document.querySelectorAll('[data-act="cl-done"]').forEach(b => b.addEventListener('click', () => {
    if (!requireAdmin()) return;
    const it = find(b.dataset.id);
    if (!it) return;
    const doneOn = doneDateFor(getExpenses().find(e => e.id === it.expenseId), todayISO());
    // That date may fall outside the selected year; follow the item so it doesn't vanish.
    filterYear = Number(doneOn.slice(0, 4));
    save({ ...it, status: 'done', doneOn });
  }));
  document.querySelectorAll('[data-act="cl-undone"]').forEach(b => b.addEventListener('click', () => {
    if (!requireAdmin()) return;
    const it = find(b.dataset.id);
    if (it) save({ ...it, status: 'todo', doneOn: null });
  }));
  document.querySelectorAll('[data-act="cl-publish"]').forEach(b => b.addEventListener('change', () => {
    if (!requireAdmin()) { renderCommittee(); return; }
    const it = find(b.dataset.id);
    if (it) save({ ...it, includeInReport: b.checked });
  }));
  document.querySelectorAll('[data-act="cl-delete"]').forEach(b => b.addEventListener('click', async () => {
    if (!requireAdmin()) return;
    const it = find(b.dataset.id);
    const ok = await confirmDialog({
      title: t('common.delete'),
      message: `${it?.title || ''} — ${t('common.deletePrompt')}`,
      danger: true, confirmText: t('common.delete'),
    });
    if (!ok) return;
    try { await deleteCommitteeItem(b.dataset.id); toast(t('committee.deleted'), 'success'); renderCommittee(); }
    catch (err) { toast(err.message || t('common.error'), 'danger'); }
  }));
}

// The inherited expense block: the linked expense's name, the payment date it
// supplies, and the documents of the expense and of that payment.
//
// *** The documents here are ADMIN-ONLY, always — including for an entry
// published to residents. Expense paperwork carries supplier pricing and bank
// details, and publishing a diary entry must never publish an invoice as a
// side effect. This screen is admin-only (the `committee` nav entry is), and
// the tenant API projection does not even return `expense_id`, so a resident
// has nothing to render this from. Do not copy this block into reports.js or
// the emailed report. ***
function renderExpenseLink(it) {
  const link = resolveExpenseLink(it, linkSources());
  if (!link) return '';
  if (link.status === 'missing') {
    // The entry survives a deleted expense and says so, rather than vanishing
    // or silently blanking.
    return `
      <div class="muted" style="font-size:12px; margin-top:6px">
        ${Icon.document} <span>${esc(t('committee.expense.missing'))}</span>
      </div>`;
  }
  const docs = link.documents;
  const expense = (getExpenses() || []).find(e => e.id === link.expenseId);
  const c = link.contact;
  const phones = c ? (c.phones?.length ? c.phones.map(p => p.phone) : [c.phone]).filter(Boolean) : [];
  return `
    <div style="font-size:12px; margin-top:6px; padding-inline-start:8px; border-inline-start:2px solid var(--border, #e5e7eb)">
      <div class="hstack" style="gap:6px; flex-wrap:wrap; align-items:center">
        <span class="muted">${esc(t('committee.expense.linked'))}:</span>
        <strong>${esc(link.expenseName || '')}</strong>
        ${link.paidOn
          ? `<span class="muted">· ${esc(t('committee.expense.paidOn'))}: ${esc(fmtDate(link.paidOn))}</span>`
          : `<span class="muted">· ${esc(t('committee.expense.noPayment'))}</span>`}
      </div>
      <div class="screen-only">
      <div class="muted" style="margin-top:2px">${esc([expense.category, expenseMeta(expense)].filter(Boolean).join(' · '))}</div>
      ${expense.notes ? `<div class="muted" style="margin-top:2px; white-space:pre-wrap">${esc(expense.notes)}</div>` : ''}
      ${c ? `
        <div class="hstack" style="gap:6px; flex-wrap:wrap; margin-top:4px">
          <span class="muted">${esc(t('committee.expense.contact'))}:</span>
          <a href="#contacts?id=${esc(c.id)}">${esc([c.company, c.name].filter(Boolean).join(' · ') || '—')}</a>
          ${phones.map(p => `<a href="tel:${esc(p)}" dir="ltr">${esc(p)}</a>`).join('')}
          ${c.email ? `<a href="mailto:${esc(c.email)}">${esc(c.email)}</a>` : ''}
        </div>` : ''}
      </div>
      ${docs.length ? `
        <div class="muted" style="margin-top:4px">${esc(t('committee.expense.docs'))}</div>
        <div class="vstack" style="gap:2px; margin-top:2px">
          ${docs.map(d => `
            <span class="hstack" style="gap:4px">
              <a href="${api.documentURL(d.id)}" target="_blank" rel="noopener" title="${esc(d.displayName || d.name)}" style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:220px">${Icon.document} ${esc(d.displayName || d.name)}</a>
              <a href="${api.documentURL(d.id)}" download="${esc(d.displayName || d.name)}" title="${esc(t('common.download'))}" style="display:inline-flex">${Icon.download}</a>
            </span>
          `).join('')}
        </div>` : ''}
    </div>`;
}

function renderRow(it) {
  const isDone = it.status === 'done';
  const date = isDone ? it.doneOn : it.targetDate;
  const published = !!it.includeInReport;
  return `
    <div class="card" data-cl="${esc(it.id)}">
      <div class="hstack" style="gap:10px; align-items:flex-start; flex-wrap:wrap">
        <div style="flex:1; min-width:240px">
          <div class="hstack" style="gap:8px; align-items:center; flex-wrap:wrap">
            <strong style="font-size:15px">${esc(it.title)}</strong>
            ${it.category ? `<span class="badge">${esc(it.category)}</span>` : ''}
            <span class="badge ${isDone ? 'badge--success' : 'badge--warning'}">${esc(t(isDone ? 'committee.status.done' : 'committee.status.todo'))}</span>
            ${date ? `<span class="muted" style="font-size:12px">${esc(fmtDate(date))}</span>` : ''}
          </div>
          ${it.details ? `<div style="white-space:pre-wrap; font-size:13px; margin-top:6px">${esc(it.details)}</div>` : ''}
          ${renderExpenseLink(it)}
          ${it.reportNote ? `<div class="muted" style="white-space:pre-wrap; font-size:12px; margin-top:4px${published ? '' : '; opacity:.6'}"><strong>${esc(t('committee.field.reportNote'))}:</strong> ${esc(it.reportNote)}</div>` : ''}
        </div>
        <div class="hstack" style="gap:8px; flex-wrap:wrap; align-items:center">
          <label class="hstack" style="gap:6px; align-items:center; cursor:pointer; font-size:13px; ${published ? 'font-weight:600' : ''}">
            <input type="checkbox" data-act="cl-publish" data-id="${esc(it.id)}" ${published ? 'checked' : ''} />
            ${esc(t(published ? 'committee.published' : 'committee.publish'))}
          </label>
          ${isDone
            ? `<button class="btn btn--sm" data-act="cl-undone" data-id="${esc(it.id)}">${esc(t('committee.unmarkDone'))}</button>`
            : `<button class="btn btn--sm" data-act="cl-done" data-id="${esc(it.id)}">${esc(t('committee.markDone'))}</button>`}
          <button class="btn btn--sm btn--icon" data-act="cl-edit" data-id="${esc(it.id)}" title="${esc(t('common.edit'))}">${Icon.edit}</button>
          <button class="btn btn--sm btn--icon" data-act="cl-delete" data-id="${esc(it.id)}" title="${esc(t('common.delete'))}">${Icon.trash}</button>
        </div>
      </div>
    </div>
  `;
}

// `draft` pre-fills a NEW entry (the expense form hands one over); it carries
// no id, so saving creates. Only a new entry offers the status choice: an
// expense sets it to done or planned, and that guess may be wrong. An existing
// entry changes status from its row.
export function openItemDialog(item = null, { draft = null } = {}) {
  if (!requireAdmin()) return;
  const isEdit = !!item;
  if (!item) item = draft;
  const cats = distinctValues(getCommitteeLog() || [], 'category');
  let status = item?.status || 'todo';
  // Hidden outright while the one-time migration is unapplied — the server
  // cannot store a link yet, and a control that silently drops its value is
  // worse than no control. A link already on the entry is still kept: the
  // field is simply absent from the form, so the save spreads the original.
  const canLinkExpense = isCommitteeExpenseLinkAvailable();
  const expenses = getExpenses() || [];
  const linkedId = item?.expenseId || '';
  // A link whose expense was deleted: keep the row selectable as "no link" so
  // saving the entry does not resurrect a dangling id.
  const linkedExists = !linkedId || expenses.some(e => e.id === linkedId);
  const m = openModal({
    title: isEdit ? t('committee.edit') : t('committee.add'),
    size: 'lg',
    body: `
      <form id="cl-form" class="form-grid">
        <div class="field field--required" style="grid-column:1/-1">
          <label class="field__label">${esc(t('committee.field.title'))}</label>
          <input class="input" name="title" required maxlength="200" value="${esc(item?.title || '')}" />
          <div class="field__hint">${esc(t('committee.field.title.hint'))}</div>
        </div>
        ${canLinkExpense ? `
        <div class="field" style="grid-column:1/-1">
          <label class="field__label">${esc(t('committee.field.expense'))}</label>
          <div id="cl-expense"></div>
          <div class="field__hint">${esc(t('committee.field.expense.hint'))}</div>
          ${linkedId && !linkedExists ? `<div class="field__hint">${esc(t('committee.expense.missing'))}</div>` : ''}
        </div>` : ''}
        <div class="field" style="grid-column:1/-1">
          <label class="field__label">${esc(t('committee.field.details'))}</label>
          <textarea class="input" name="details" rows="3" maxlength="4000">${esc(item?.details || '')}</textarea>
        </div>
        <div class="field" style="grid-column:1/-1">
          <label class="field__label">${esc(t('committee.field.reportNote'))}</label>
          <textarea class="input" name="reportNote" rows="2" maxlength="1000">${esc(item?.reportNote || '')}</textarea>
          <div class="field__hint">${esc(t('committee.field.reportNote.hint'))}</div>
        </div>
        <div class="field">
          <label class="field__label">${esc(t('committee.field.category'))}</label>
          <input class="input" name="category" list="cl-cats" maxlength="100" value="${esc(item?.category || '')}" />
          <datalist id="cl-cats">${cats.map(c => `<option value="${esc(c)}"></option>`).join('')}</datalist>
        </div>
        <div class="field">
          <label class="field__label">${esc(t('committee.field.targetDate'))}</label>
          <input class="input" type="date" name="targetDate" value="${esc(item?.targetDate || '')}" />
        </div>
        ${!isEdit ? `
        <div class="field">
          <label class="field__label">${esc(t('committee.field.status'))}</label>
          <select class="select" id="cl-status">
            ${['done', 'todo'].map(s => `<option value="${s}" ${s === status ? 'selected' : ''}>${esc(t(`committee.status.${s}`))}</option>`).join('')}
          </select>
        </div>` : ''}
        ${status === 'done' || !isEdit ? `
        <div class="field field--required" id="cl-done-field" style="${status === 'done' ? '' : 'display:none'}">
          <label class="field__label">${esc(t('committee.field.doneOn'))}</label>
          <input class="input" type="date" name="doneOn" required value="${esc(item?.doneOn || (isEdit ? '' : todayISO()))}" />
        </div>` : ''}
      </form>
    `,
    footer: `
      <button class="btn" data-act="cancel">${esc(t('common.cancel'))}</button>
      <button class="btn btn--primary" data-act="save">${esc(t('common.save'))}</button>
    `,
  });
  if (!m) return;
  const pickerHost = m.bodyEl.querySelector('#cl-expense');
  const statusSel = m.bodyEl.querySelector('#cl-status');
  let statusChosen = false;
  const setStatus = (s) => {
    status = s;
    statusSel.value = s;
    m.bodyEl.querySelector('#cl-done-field').style.display = s === 'done' ? '' : 'none';
  };
  statusSel?.addEventListener('change', () => { statusChosen = true; setStatus(statusSel.value); });

  // Picking an expense fills the entry from it. Only fields that are empty, or
  // still hold what was filled in automatically, are touched: text the admin
  // typed is never overwritten, and switching expenses replaces the old values.
  // The saved date of an existing entry counts as automatic: picking an expense
  // for it means the date should be the expense's.
  const auto = {
    doneOn: item?.doneOn || todayISO(),
    targetDate: status === 'done' ? '' : (item?.targetDate || ''),
    ...(draft || {}),
  };
  const fill = (name, val) => {
    const el = m.bodyEl.querySelector(`#cl-form [name="${name}"]`);
    if (!el || (el.value && el.value !== auto[name])) return;
    el.value = val;
    auto[name] = val;
  };
  const inherit = (expense) => {
    const from = draftFromExpense(expense, todayISO());
    if (statusSel && !statusChosen) setStatus(from.status);
    const day = from.doneOn || from.targetDate;
    fill('title', from.title);
    fill('category', from.category);
    fill('targetDate', status === 'done' ? '' : day);
    if (status === 'done') fill('doneOn', day);
  };
  if (pickerHost) mountExpensePicker(pickerHost, linkedId, inherit);
  m.footerEl.querySelector('[data-act="cancel"]').addEventListener('click', () => m.close());
  m.footerEl.querySelector('[data-act="save"]').addEventListener('click', async () => {
    if (!requireAdmin()) return;
    const data = Object.fromEntries(new FormData(m.bodyEl.querySelector('#cl-form')).entries());
    if (!data.title?.trim()) { toast(t('tickets.field.titleRequired'), 'warning'); return; }
    if (status === 'done' && !data.doneOn) { toast(t('committee.doneOnRequired'), 'warning'); return; }
    const saveBtn = m.footerEl.querySelector('[data-act="save"]');
    saveBtn.disabled = true;
    try {
      // Spread the original so status / includeInReport / id survive the edit.
      await upsertCommitteeItem({
        ...(item || { status: 'todo', includeInReport: false }),
        title: data.title.trim(),
        details: data.details || '',
        reportNote: data.reportNote || '',
        category: data.category?.trim() || '',
        status,
        targetDate: data.targetDate || null,
        doneOn: status === 'done' ? data.doneOn : null,
        // Only when the field was actually rendered; otherwise the spread
        // above keeps whatever link the entry already had. A link to a
        // deleted expense is dropped rather than re-sent (the server would
        // reject the dangling id with a 400).
        ...(canLinkExpense ? { expenseId: data.expenseId || null } : (linkedExists ? {} : { expenseId: null })),
      });
      toast(t('committee.saved'), 'success');
      m.close();
      // The dialog also opens over the expenses and tickets screens; rendering
      // the diary there would replace the page under the admin.
      if (location.hash.startsWith('#committee')) renderCommittee();
    } catch (err) {
      toast(err.message || t('common.error'), 'danger');
      saveBtn.disabled = false;
    }
  });
}
