// Building-level income ("הכנסות נוספות") — money the building receives that
// belongs to no apartment: supplier credits (זיכוי), roof-antenna rent, a let
// parking space or storage room.
//
// Deliberately NOT keyed to an apartment. It counts toward the building
// balance but never toward the apartment collection-rate statistic — see
// docs/superpowers/specs/2026-08-15-other-income-design.md.
//
//   GET    /api/other-income        — list (any logged-in user; reads are not
//                                     role-filtered, transparency is intended)
//   POST   /api/other-income        — create (admin)
//   PUT    /api/other-income?id=... — update (admin)
//   DELETE /api/other-income?id=... — delete (admin)
//
// Receipts attach via the documents API with targetType='other_income'.

import { json, error, readJSON, pickStr, pickNum, isISODate, uid } from '../lib/util.js';
import { requireRead, requireAdmin } from '../lib/guard.js';
import { logAudit } from '../lib/audit.js';

const SAFE_FIELDS = `id, received_on AS receivedOn, amount, category, payer,
  method, notes, created_at AS createdAt`;

// Upserts (or clears) the contact link for an income row. A falsy contactId
// removes the link, which is how the UI says "back to free text".
async function writeContactLink(db, incomeId, contactId) {
  if (contactId) {
    await db.prepare(
      'INSERT INTO other_income_contact_link (income_id, contact_id) VALUES (?, ?) ' +
      'ON CONFLICT(income_id) DO UPDATE SET contact_id = excluded.contact_id'
    ).bind(incomeId, contactId).run();
  } else {
    await db.prepare('DELETE FROM other_income_contact_link WHERE income_id = ?').bind(incomeId).run();
  }
}

// Attaches contactId to a row. Kept separate from SAFE_FIELDS because the link
// lives in its own table.
async function withContact(db, row) {
  if (!row) return row;
  const link = await db.prepare('SELECT contact_id AS contactId FROM other_income_contact_link WHERE income_id = ?')
    .bind(row.id).first();
  row.contactId = link?.contactId || null;
  return row;
}

// Shared validation for POST and PUT. Returns { values } or { err }.
function readPayload(body) {
  const receivedOn = isISODate(body.receivedOn) ? body.receivedOn : null;
  const amount = pickNum(body.amount);
  if (!receivedOn) return { err: error('תאריך קבלה חסר או לא תקין', 400) };
  if (amount == null || !Number.isFinite(amount)) return { err: error('סכום חסר', 400) };
  // Mirrors apartment_adjustments: a correction is made by deleting the row,
  // not by recording a negative receipt.
  if (amount <= 0) return { err: error('הסכום חייב להיות גדול מאפס', 400) };
  return {
    values: {
      receivedOn,
      amount,
      category: pickStr(body.category, 100).trim() || null,
      payer: pickStr(body.payer, 200).trim() || null,
      method: pickStr(body.method, 16) || null,
      notes: pickStr(body.notes, 1000) || null,
      contactId: pickStr(body.contactId, 80) || null,
    },
  };
}

export const onRequestGet = async ({ request, env }) => {
  const r = await requireRead(env, request); if (r.error) return r.error;
  const rows = await env.DB.prepare(
    `SELECT ${SAFE_FIELDS} FROM other_income ORDER BY received_on DESC, created_at DESC`
  ).all();
  // One query for all links rather than one per row.
  const links = await env.DB.prepare(
    'SELECT income_id AS incomeId, contact_id AS contactId FROM other_income_contact_link'
  ).all();
  const linkMap = new Map((links.results || []).map(l => [l.incomeId, l.contactId]));
  for (const r of rows.results) r.contactId = linkMap.get(r.id) || null;
  return json({ otherIncome: rows.results });
};

export const onRequestPost = async ({ request, env }) => {
  const r = await requireAdmin(env, request); if (r.error) return r.error;
  let body; try { body = await readJSON(request); } catch { return error('בקשה לא תקינה'); }
  const { values, err } = readPayload(body);
  if (err) return err;

  const id = uid('oinc-');
  await env.DB.prepare(
    'INSERT INTO other_income (id, received_on, amount, category, payer, method, notes) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).bind(id, values.receivedOn, values.amount, values.category, values.payer, values.method, values.notes).run();
  await writeContactLink(env.DB, id, values.contactId);
  await logAudit(env.DB, request, {
    event: 'other_income_created', role: 'admin', userLabel: r.sess.userLabel,
    meta: { id, amount: values.amount, category: values.category, payer: values.payer }, success: true,
  });
  const row = await env.DB.prepare(`SELECT ${SAFE_FIELDS} FROM other_income WHERE id = ?`).bind(id).first();
  return json(await withContact(env.DB, row), { status: 201 });
};

export const onRequestPut = async ({ request, env }) => {
  const r = await requireAdmin(env, request); if (r.error) return r.error;
  const id = new URL(request.url).searchParams.get('id');
  if (!id) return error('id חסר', 400);
  let body; try { body = await readJSON(request); } catch { return error('בקשה לא תקינה'); }
  const { values, err } = readPayload(body);
  if (err) return err;

  const existing = await env.DB.prepare('SELECT id FROM other_income WHERE id = ?').bind(id).first();
  if (!existing) return error('רשומה לא נמצאה', 404);

  await env.DB.prepare(
    'UPDATE other_income SET received_on = ?, amount = ?, category = ?, payer = ?, method = ?, notes = ? WHERE id = ?'
  ).bind(values.receivedOn, values.amount, values.category, values.payer, values.method, values.notes, id).run();
  await writeContactLink(env.DB, id, values.contactId);
  await logAudit(env.DB, request, {
    event: 'other_income_updated', role: 'admin', userLabel: r.sess.userLabel,
    meta: { id, amount: values.amount }, success: true,
  });
  const row = await env.DB.prepare(`SELECT ${SAFE_FIELDS} FROM other_income WHERE id = ?`).bind(id).first();
  return json(await withContact(env.DB, row));
};

export const onRequestDelete = async ({ request, env }) => {
  const r = await requireAdmin(env, request); if (r.error) return r.error;
  const id = new URL(request.url).searchParams.get('id');
  if (!id) return error('id חסר', 400);
  // other_income_documents cascades via its income_id FK. The documents rows
  // themselves survive, so the files stay in the documents library.
  await env.DB.prepare('DELETE FROM other_income WHERE id = ?').bind(id).run();
  await logAudit(env.DB, request, {
    event: 'other_income_deleted', role: 'admin', userLabel: r.sess.userLabel,
    meta: { id }, success: true,
  });
  return json({ ok: true });
};
