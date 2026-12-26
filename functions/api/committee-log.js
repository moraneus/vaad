// Committee log ("יומן ועד") — the building committee's private record of
// maintenance work done and planned. Selected items are published into
// residents' reports; everything else stays internal.
//
// docs/superpowers/specs/2026-12-12-committee-log-design.md
//
//   GET    /api/committee-log        — admin: every row. Tenant: published
//                                      rows only, WITHOUT `details`.
//   POST   /api/committee-log        — create (admin)
//   PUT    /api/committee-log?id=... — update (admin)
//   DELETE /api/committee-log?id=... — delete (admin)
//
// `details` holds the committee's candid notes and must never reach a tenant.
// That is enforced by column projection, not by stripping after the fact:
// TENANT_FIELDS simply does not name the column, so no code path can leak it.
//
// `expense_id` is withheld from tenants on the same principle — see the comment
// on TENANT_FIELDS. An entry linked to an expense inherits that expense's
// payment date and documents, and those documents stay ADMIN-ONLY even when
// the entry is published to residents.

import { json, error, readJSON, pickStr, isISODate, uid } from '../lib/util.js';
import { requireRead, requireAdmin } from '../lib/guard.js';
import { logAudit } from '../lib/audit.js';

const ADMIN_FIELDS = `id, title, details, report_note AS reportNote, category,
  status, target_date AS targetDate, done_on AS doneOn,
  include_in_report AS includeInReport, created_at AS createdAt,
  expense_id AS expenseId`;

// The same list for a database that predates `expense_id` — see the migration
// note below. Nothing else differs.
const ADMIN_FIELDS_LEGACY = `id, title, details, report_note AS reportNote, category,
  status, target_date AS targetDate, done_on AS doneOn,
  include_in_report AS includeInReport, created_at AS createdAt`;

// Same list minus `details` AND minus `expense_id`. Keep these in step by
// hand; the tenant test asserts the projection omits both columns.
//
// `expense_id` is withheld from tenants for the same reason as `details`, and
// the reason is worth stating because it is not obvious: inherited expense
// documents are admin-only EVEN FOR A PUBLISHED ENTRY (supplier pricing, bank
// details), and the expense id is the handle on them. GET /api/expense-payments
// is readable by any session, so a resident holding an expense id could walk it
// to a payment id and from there to a document id. The id is the leak, so no
// tenant projection may ever name it.
const TENANT_FIELDS = `id, title, report_note AS reportNote, category,
  status, target_date AS targetDate, done_on AS doneOn,
  include_in_report AS includeInReport, created_at AS createdAt`;

// --- Missing-column tolerance -------------------------------------------
//
// `expense_id` arrived after the first release. `schema.sql` is re-run on every
// deploy and deliberately carries no ALTER TABLE, so an EXISTING database gains
// the column only when the one-time migration in docs/operations.md is applied
// by hand. Until then every statement naming the column fails, which would mean
// a 500 on every committee-log request — the whole diary gone over a column.
//
// So each statement runs optimistically WITH the column and is retried once
// WITHOUT it if it fails. No extra round trip on a migrated database (the
// normal case), one on an un-migrated one, and no cached flag to go stale: the
// instant the migration is applied the first attempt starts succeeding. The
// retried statements are a single SELECT, INSERT or UPDATE each, so a failed
// first attempt has written nothing. ONLY a missing-column error is retried:
// retrying on anything else (a transient D1 failure, a foreign key broken by a
// concurrent delete) would save the entry with its link silently dropped.
//
// Every write validates `expenseId` against `expenses` beforehand, so a
// foreign-key violation cannot be mistaken for a missing column and quietly
// turn into a saved entry with the link dropped.
const isMissingColumn = (e) =>
  /(no such column:?|no column named)\s+\S*expense_id/i.test(String(e?.message || e));

async function withExpenseColumn(fn) {
  try {
    return { value: await fn(true), hasExpenseId: true };
  } catch (e) {
    if (!isMissingColumn(e)) throw e;
    return { value: await fn(false), hasExpenseId: false };
  }
}

// Shared validation for POST and PUT. Returns { values } or { err }.
// isISODate is format-only ('2026-13-45' passes); an out-of-range date would
// make the item invisible in every year (itemYear -> null), so check the calendar.
function isRealDate(s) {
  if (!isISODate(s)) return false;
  const [y, m, d] = String(s).slice(0, 10).split('-').map(Number);
  return m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function readPayload(body) {
  const title = pickStr(body.title, 200).trim();
  if (!title) return { err: error('כותרת חסרה', 400) };
  const status = body.status === 'done' ? 'done' : body.status === 'todo' ? 'todo' : null;
  if (!status) return { err: error('סטטוס לא תקין', 400) };
  const hasTarget = body.targetDate != null && body.targetDate !== '';
  if (hasTarget && !isRealDate(body.targetDate)) return { err: error('תאריך יעד לא תקין', 400) };
  const targetDate = hasTarget ? body.targetDate : null;
  // A dateless done item belongs to no year (see committee-log.js), so it
  // would vanish from every view and report with no explanation.
  if (status === 'done' && !isRealDate(body.doneOn)) {
    return { err: error('פריט שהושלם דורש תאריך ביצוע', 400) };
  }
  return {
    values: {
      title,
      expenseId: pickStr(body.expenseId, 80).trim() || null,
      details: pickStr(body.details, 4000).trim() || null,
      reportNote: pickStr(body.reportNote, 1000).trim() || null,
      category: pickStr(body.category, 100).trim() || null,
      status,
      targetDate,
      // Un-marking an item clears its completion date.
      doneOn: status === 'done' ? body.doneOn : null,
      includeInReport: body.includeInReport ? 1 : 0,
    },
  };
}

// Does this expense exist? Guards the link so an unknown id is a 400 instead
// of a foreign-key failure that the missing-column retry would swallow.
async function expenseMissing(env, expenseId) {
  if (!expenseId) return false;
  const row = await env.DB.prepare('SELECT id FROM expenses WHERE id = ?').bind(expenseId).first();
  return !row;
}

export const onRequestGet = async ({ request, env }) => {
  const r = await requireRead(env, request); if (r.error) return r.error;
  // A tenant's projection never names expense_id, so it needs no fallback and
  // gets no `expenseLinkAvailable`: residents are told nothing about the link.
  if (r.sess.role !== 'admin') {
    const rows = await env.DB.prepare(
      `SELECT ${TENANT_FIELDS} FROM committee_log WHERE include_in_report = 1 ORDER BY created_at DESC, id DESC`
    ).all();
    return json({ items: (rows.results || []).map(i => ({ ...i, includeInReport: !!i.includeInReport })) });
  }
  const { value: rows, hasExpenseId } = await withExpenseColumn(
    (withCol) => env.DB.prepare(
      `SELECT ${withCol ? ADMIN_FIELDS : ADMIN_FIELDS_LEGACY} FROM committee_log ORDER BY created_at DESC, id DESC`
    ).all()
  );
  const items = (rows.results || []).map(i => ({ ...i, includeInReport: !!i.includeInReport }));
  // Tells the admin UI whether to offer the expense picker at all. False means
  // the one-time migration has not been applied yet, so a link cannot be saved
  // — better a hidden field than a control that silently loses its value.
  return json({ items, expenseLinkAvailable: hasExpenseId });
};

export const onRequestPost = async ({ request, env }) => {
  const r = await requireAdmin(env, request); if (r.error) return r.error;
  let body; try { body = await readJSON(request); } catch { return error('בקשה לא תקינה'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
  const { values: v, err } = readPayload(body);
  if (err) return err;

  if (await expenseMissing(env, v.expenseId)) return error('ההוצאה המקושרת לא נמצאה', 400);

  const id = uid('clog-');
  await withExpenseColumn((withCol) => env.DB.prepare(
    'INSERT INTO committee_log (id, title, details, report_note, category, status, target_date, done_on, include_in_report'
    + (withCol ? ', expense_id' : '') + ') '
    + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?' + (withCol ? ', ?' : '') + ')'
  ).bind(
    ...[id, v.title, v.details, v.reportNote, v.category, v.status, v.targetDate, v.doneOn, v.includeInReport],
    ...(withCol ? [v.expenseId] : []),
  ).run());
  await logAudit(env.DB, request, {
    event: 'committee_log_created', role: 'admin', userLabel: r.sess.userLabel,
    meta: { id, title: v.title, status: v.status, includeInReport: v.includeInReport, expenseId: v.expenseId }, success: true,
  });
  const { value: row } = await withExpenseColumn((withCol) => env.DB
    .prepare(`SELECT ${withCol ? ADMIN_FIELDS : ADMIN_FIELDS_LEGACY} FROM committee_log WHERE id = ?`)
    .bind(id).first());
  return json(row ? { ...row, includeInReport: !!row.includeInReport } : { id }, { status: 201 });
};

export const onRequestPut = async ({ request, env }) => {
  const r = await requireAdmin(env, request); if (r.error) return r.error;
  const id = new URL(request.url).searchParams.get('id');
  if (!id) return error('id חסר', 400);
  let body; try { body = await readJSON(request); } catch { return error('בקשה לא תקינה'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
  const { values: v, err } = readPayload(body);
  if (err) return err;

  const existing = await env.DB.prepare('SELECT id FROM committee_log WHERE id = ?').bind(id).first();
  if (!existing) return error('רשומה לא נמצאה', 404);
  if (await expenseMissing(env, v.expenseId)) return error('ההוצאה המקושרת לא נמצאה', 400);

  // expense_id is bound in the SET list (not appended) so its parameter index
  // stays put whether or not the column exists; the test pins that index.
  await withExpenseColumn((withCol) => env.DB.prepare(
    'UPDATE committee_log SET title = ?, details = ?, report_note = ?, category = ?, status = ?, '
    + 'target_date = ?, done_on = ?, ' + (withCol ? 'expense_id = ?, ' : '')
    + "include_in_report = ?, updated_at = datetime('now') WHERE id = ?"
  ).bind(
    ...[v.title, v.details, v.reportNote, v.category, v.status, v.targetDate, v.doneOn],
    ...(withCol ? [v.expenseId] : []),
    v.includeInReport, id,
  ).run());
  await logAudit(env.DB, request, {
    event: 'committee_log_updated', role: 'admin', userLabel: r.sess.userLabel,
    meta: { id, status: v.status, includeInReport: v.includeInReport, expenseId: v.expenseId }, success: true,
  });
  return json({ ok: true });
};

export const onRequestDelete = async ({ request, env }) => {
  const r = await requireAdmin(env, request); if (r.error) return r.error;
  const id = new URL(request.url).searchParams.get('id');
  if (!id) return error('id חסר', 400);
  const existing = await env.DB.prepare('SELECT id FROM committee_log WHERE id = ?').bind(id).first();
  if (!existing) return error('רשומה לא נמצאה', 404);
  await env.DB.prepare('DELETE FROM committee_log WHERE id = ?').bind(id).run();
  await logAudit(env.DB, request, {
    event: 'committee_log_deleted', role: 'admin', userLabel: r.sess.userLabel,
    meta: { id }, success: true,
  });
  return json({ ok: true });
};
