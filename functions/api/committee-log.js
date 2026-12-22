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

import { json, error, readJSON, pickStr, isISODate, uid } from '../lib/util.js';
import { requireRead, requireAdmin } from '../lib/guard.js';
import { logAudit } from '../lib/audit.js';

const ADMIN_FIELDS = `id, title, details, report_note AS reportNote, category,
  status, target_date AS targetDate, done_on AS doneOn,
  include_in_report AS includeInReport, created_at AS createdAt`;

// Same list minus `details`. Keep these two in step by hand; the tenant test
// asserts the projection omits the column.
const TENANT_FIELDS = `id, title, report_note AS reportNote, category,
  status, target_date AS targetDate, done_on AS doneOn,
  include_in_report AS includeInReport, created_at AS createdAt`;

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

export const onRequestGet = async ({ request, env }) => {
  const r = await requireRead(env, request); if (r.error) return r.error;
  const sql = r.sess.role === 'admin'
    ? `SELECT ${ADMIN_FIELDS} FROM committee_log ORDER BY created_at DESC, id DESC`
    : `SELECT ${TENANT_FIELDS} FROM committee_log WHERE include_in_report = 1 ORDER BY created_at DESC, id DESC`;
  const rows = await env.DB.prepare(sql).all();
  const items = (rows.results || []).map(i => ({ ...i, includeInReport: !!i.includeInReport }));
  return json({ items });
};

export const onRequestPost = async ({ request, env }) => {
  const r = await requireAdmin(env, request); if (r.error) return r.error;
  let body; try { body = await readJSON(request); } catch { return error('בקשה לא תקינה'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
  const { values: v, err } = readPayload(body);
  if (err) return err;

  const id = uid('clog-');
  await env.DB.prepare(
    'INSERT INTO committee_log (id, title, details, report_note, category, status, target_date, done_on, include_in_report) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(id, v.title, v.details, v.reportNote, v.category, v.status, v.targetDate, v.doneOn, v.includeInReport).run();
  await logAudit(env.DB, request, {
    event: 'committee_log_created', role: 'admin', userLabel: r.sess.userLabel,
    meta: { id, title: v.title, status: v.status, includeInReport: v.includeInReport }, success: true,
  });
  const row = await env.DB.prepare(`SELECT ${ADMIN_FIELDS} FROM committee_log WHERE id = ?`).bind(id).first();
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

  await env.DB.prepare(
    'UPDATE committee_log SET title = ?, details = ?, report_note = ?, category = ?, status = ?, ' +
    "target_date = ?, done_on = ?, include_in_report = ?, updated_at = datetime('now') WHERE id = ?"
  ).bind(v.title, v.details, v.reportNote, v.category, v.status, v.targetDate, v.doneOn, v.includeInReport, id).run();
  await logAudit(env.DB, request, {
    event: 'committee_log_updated', role: 'admin', userLabel: r.sess.userLabel,
    meta: { id, status: v.status, includeInReport: v.includeInReport }, success: true,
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
