// POST   /api/settings/sqm-rate-history { effectiveFrom, amount, id? } — admin
// DELETE /api/settings/sqm-rate-history?id=...                          — admin
//
// Global price-per-square-meter rate, time-versioned like monthly_fee_history.
// Unlike the monthly fee, zero rows is valid (means "no global ₪/m² rate set"),
// so deletion is unconditional.

import { json, error, readJSON, pickNum, isISODate, uid } from '../../lib/util.js';
import { requireAdmin } from '../../lib/guard.js';
import { logAudit } from '../../lib/audit.js';

export const onRequestPost = async ({ request, env }) => {
  const r = await requireAdmin(env, request); if (r.error) return r.error;
  let body; try { body = await readJSON(request); } catch { return error('בקשה לא תקינה'); }
  const effectiveFrom = body.effectiveFrom;
  const amount = pickNum(body.amount);
  if (!isISODate(effectiveFrom)) return error('תאריך לא תקף', 400);
  if (amount == null || amount < 0) return error('תעריף לא תקף', 400);
  const db = env.DB;
  if (body.id) {
    await db.prepare('UPDATE sqm_rate_history SET effective_from = ?, amount = ? WHERE id = ?').bind(effectiveFrom, amount, body.id).run();
  } else {
    await db.prepare('INSERT INTO sqm_rate_history (id, effective_from, amount) VALUES (?, ?, ?)').bind(uid('sqm-'), effectiveFrom, amount).run();
  }
  await logAudit(db, request, { event: 'sqm_rate_changed', role: 'admin', userLabel: 'מנהל', success: true });
  return json({ ok: true });
};

export const onRequestDelete = async ({ request, env }) => {
  const r = await requireAdmin(env, request); if (r.error) return r.error;
  const id = new URL(request.url).searchParams.get('id');
  if (!id) return error('id חסר', 400);
  await env.DB.prepare('DELETE FROM sqm_rate_history WHERE id = ?').bind(id).run();
  return json({ ok: true });
};
