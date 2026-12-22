// Committee log ("יומן ועד") — admin-only.
//
// The committee's private record of maintenance work done and planned. This
// screen is the handout for the annual committee meeting, so it shows EVERY
// item regardless of publish state and it prints. Which items residents see is
// decided per row by the publish toggle (the reports screen applies it).

import { getCommitteeLog, getSettings, upsertCommitteeItem, deleteCommitteeItem } from '../store.js';
import { availableYears } from '../calc.js';
import { plannedForYear, doneInPeriod } from '../committee-log.js';
import { distinctValues } from '../other-income.js';
import { esc, fmtDate, todayISO } from '../utils.js';
import { t } from '../i18n.js';
import { setHTML, renderPageHeader, renderEmpty, openModal, confirmDialog, toast, requireAdmin, Icon } from '../ui.js';

let filterYear = new Date().getFullYear();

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
