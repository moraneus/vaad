// GET    /api/apartment-fee-history        — list all pricing rows (any logged-in user)
// POST   /api/apartment-fee-history        — create/update a pricing row (admin)
// DELETE /api/apartment-fee-history?id=...  — delete a pricing row (admin)
//
// Per-apartment, time-versioned monthly-fee pricing. Each row says: "from
// effective_from onward, this apartment is priced as <mode>". The most recent
// row whose effective_from precedes a given month governs that month; earlier
// months keep their previous value. See functions/lib/fee-resolver.js.

import { json, error, readJSON, pickStr, pickNum, isISODate, uid } from '../lib/util.js';
import { requireRead, requireAdmin } from '../lib/guard.js';
import { logAudit } from '../lib/audit.js';

const SAFE_FIELDS = `id, apartment_id AS apartmentId, effective_from AS effectiveFrom,
  mode, fixed_amount AS fixedAmount, area_sqm AS areaSqm, rate_per_sqm AS ratePerSqm,
  updated_at AS updatedAt`;

const MODES = ['default', 'fixed', 'area'];

export const onRequestGet = async ({ request, env }) => {
  const r = await requireRead(env, request); if (r.error) return r.error;
  const rows = await env.DB.prepare(
    `SELECT ${SAFE_FIELDS} FROM apartment_fee_history ORDER BY apartment_id, effective_from ASC`
  ).all();
  return json({ history: rows.results });
};

export const onRequestPost = async ({ request, env }) => {
  const r = await requireAdmin(env, request); if (r.error) return r.error;
  let body; try { body = await readJSON(request); } catch { return error('בקשה לא תקינה'); }

  const apartmentId = pickStr(body.apartmentId, 80);
  const effectiveFrom = body.effectiveFrom;
  const mode = MODES.includes(body.mode) ? body.mode : 'default';
  if (!apartmentId) return error('שדות חובה חסרים', 400);
  if (!isISODate(effectiveFrom)) return error('תאריך לא תקף', 400);

  // Per-mode field validation. Unused fields are stored NULL so the resolver
  // never reads a stale value from a previous mode.
  let fixedAmount = null, areaSqm = null, ratePerSqm = null;
  if (mode === 'fixed') {
    fixedAmount = pickNum(body.fixedAmount);
    if (fixedAmount == null || fixedAmount < 0) return error('סכום לא תקף', 400);
  } else if (mode === 'area') {
    areaSqm = pickNum(body.areaSqm);
    if (areaSqm == null || areaSqm <= 0) return error('שטח (מ"ר) חייב להיות חיובי', 400);
    // rate_per_sqm is optional: omitted → use the global ₪/m² rate.
    if (body.ratePerSqm != null && body.ratePerSqm !== '') {
      ratePerSqm = pickNum(body.ratePerSqm);
      if (ratePerSqm == null || ratePerSqm < 0) return error('תעריף למ"ר לא תקף', 400);
    }
  }

  const apt = await env.DB.prepare('SELECT id FROM apartments WHERE id = ?').bind(apartmentId).first();
  if (!apt) return error('דירה לא נמצאה', 404);

  const db = env.DB;
  if (body.id) {
    await db.prepare(
      `UPDATE apartment_fee_history
         SET effective_from = ?, mode = ?, fixed_amount = ?, area_sqm = ?, rate_per_sqm = ?, updated_at = datetime('now')
       WHERE id = ?`
    ).bind(effectiveFrom, mode, fixedAmount, areaSqm, ratePerSqm, body.id).run();
  } else {
    await db.prepare(
      `INSERT INTO apartment_fee_history (id, apartment_id, effective_from, mode, fixed_amount, area_sqm, rate_per_sqm)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(uid('aptfee-'), apartmentId, effectiveFrom, mode, fixedAmount, areaSqm, ratePerSqm).run();
  }
  await logAudit(db, request, { event: 'apartment_fee_changed', role: 'admin', userLabel: r.sess?.userLabel || 'מנהל', success: true, meta: { apartmentId, mode, effectiveFrom } });
  return json({ ok: true });
};

export const onRequestDelete = async ({ request, env }) => {
  const r = await requireAdmin(env, request); if (r.error) return r.error;
  const id = new URL(request.url).searchParams.get('id');
  if (!id) return error('id חסר', 400);
  await env.DB.prepare('DELETE FROM apartment_fee_history WHERE id = ?').bind(id).run();
  await logAudit(env.DB, request, { event: 'apartment_fee_deleted', role: 'admin', userLabel: r.sess?.userLabel || 'מנהל', success: true, meta: { id } });
  return json({ ok: true });
};
