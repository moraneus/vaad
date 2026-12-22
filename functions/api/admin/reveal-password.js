// GET /api/admin/reveal-password?scope=...&id=...
// Returns the admin-stashed plaintext password for a user. Master admin only.
// Audited so every reveal is traceable.
//
// scope: 'apartment-tenant' | 'apartment-owner-legacy' | 'owner'
// id   : apartmentId or ownerId
//
// Response:
//   { plaintext: '...', updatedAt: '...' }    when stash exists
//   { plaintext: null }                       when no stash (user has self-changed,
//                                              or password is too old to have been stashed)

import { json, error } from '../../lib/util.js';
import { requireMasterAdmin } from '../../lib/guard.js';
import { revealPassword } from '../../lib/password-stash.js';
import { logAudit } from '../../lib/audit.js';

const VALID_SCOPES = new Set(['apartment-tenant', 'apartment-owner-legacy', 'owner']);

export const onRequestGet = async ({ request, env }) => {
  const db = env.DB;
  // Master admin only — apartment-admins or owner-sessions can't peek.
  const guard = await requireMasterAdmin(env, request); if (guard.error) return guard.error;
  const sess = guard.sess;

  const url = new URL(request.url);
  const scope = url.searchParams.get('scope');
  const id = url.searchParams.get('id');
  if (!scope || !VALID_SCOPES.has(scope)) return error('scope לא תקף', 400);
  if (!id) return error('id חסר', 400);

  const result = await revealPassword(db, env, scope, id);
  await logAudit(db, request, { event: 'password_revealed', role: 'admin', userLabel: 'מנהל', success: !!result, meta: { scope, id } });
  if (!result) return json({ plaintext: null });
  return json({ plaintext: result.plaintext, updatedAt: result.updatedAt });
};
