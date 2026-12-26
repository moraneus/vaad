// Committee log ("יומן ועד") — admin-only.
//
// The committee's private record of maintenance work done and planned. This
// screen is the handout for the annual committee meeting, so it shows EVERY
// item regardless of publish state and it prints. Which items residents see is
// decided per row by the publish toggle (the reports screen applies it).

import {
  getCommitteeLog, getSettings, upsertCommitteeItem, deleteCommitteeItem,
  getExpenses, getExpensePayments, getDocuments, isCommitteeExpenseLinkAvailable,
} from '../store.js';
import { availableYears } from '../calc.js';
import { plannedForYear, doneInPeriod, resolveExpenseLink } from '../committee-log.js';
import { distinctValues } from '../other-income.js';
import { esc, fmtDate, fmtCurrency, todayISO } from '../utils.js';
import { t } from '../i18n.js';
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
});

// Several expenses share a name (the same supplier, year after year), so the
// picker shows what tells them apart: type, period and amount.
function expenseLabel(e) {
  const from = e.oneOffDate || e.billDate || e.startDate;
  const when = from ? fmtDate(from) + (!e.oneOffDate && e.endDate ? `–${fmtDate(e.endDate)}` : '') : '';
  return [e.name || e.id, t(`exp.type.${e.type}`), when, fmtCurrency(e.amount)].filter(Boolean).join(' · ');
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
    // Today may fall outside the selected year; follow the item so it doesn't vanish.
    const today = todayISO();
    filterYear = Number(today.slice(0, 4));
    save({ ...it, status: 'done', doneOn: today });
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
  return `
    <div style="font-size:12px; margin-top:6px; padding-inline-start:8px; border-inline-start:2px solid var(--border, #e5e7eb)">
      <div class="hstack" style="gap:6px; flex-wrap:wrap; align-items:center">
        <span class="muted">${esc(t('committee.expense.linked'))}:</span>
        <strong>${esc(link.expenseName || '')}</strong>
        ${link.paidOn
          ? `<span class="muted">· ${esc(t('committee.expense.paidOn'))}: ${esc(fmtDate(link.paidOn))}</span>`
          : `<span class="muted">· ${esc(t('committee.expense.noPayment'))}</span>`}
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

function openItemDialog(item = null) {
  const isEdit = !!item;
  const cats = distinctValues(getCommitteeLog() || [], 'category');
  const status = item?.status || 'todo';
  // Hidden outright while the one-time migration is unapplied — the server
  // cannot store a link yet, and a control that silently drops its value is
  // worse than no control. A link already on the entry is still kept: the
  // field is simply absent from the form, so the save spreads the original.
  const canLinkExpense = isCommitteeExpenseLinkAvailable();
  const expenses = (getExpenses() || []).slice()
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'he'));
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
        ${canLinkExpense ? `
        <div class="field" style="grid-column:1/-1">
          <label class="field__label">${esc(t('committee.field.expense'))}</label>
          <select class="select" name="expenseId">
            <option value="">${esc(t('committee.field.expense.none'))}</option>
            ${expenses.map(e => `<option value="${esc(e.id)}" ${linkedExists && e.id === linkedId ? 'selected' : ''}>${esc(expenseLabel(e))}</option>`).join('')}
          </select>
          <div class="field__hint">${esc(t('committee.field.expense.hint'))}</div>
          ${linkedId && !linkedExists ? `<div class="field__hint">${esc(t('committee.expense.missing'))}</div>` : ''}
        </div>` : ''}
        ${status === 'done' ? `
        <div class="field field--required">
          <label class="field__label">${esc(t('committee.field.doneOn'))}</label>
          <input class="input" type="date" name="doneOn" required value="${esc(item?.doneOn || '')}" />
        </div>` : ''}
      </form>
    `,
    footer: `
      <button class="btn" data-act="cancel">${esc(t('common.cancel'))}</button>
      <button class="btn btn--primary" data-act="save">${esc(t('common.save'))}</button>
    `,
  });
  if (!m) return;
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
      renderCommittee();
    } catch (err) {
      toast(err.message || t('common.error'), 'danger');
      saveBtn.disabled = false;
    }
  });
}
