// Permission guards for API endpoints.

import { error } from './util.js';
import { loadSession } from './session.js';

export async function requireSession(env, request) {
  const sess = await loadSession(env.DB, request, env);
  if (!sess) return { error: error('יש להתחבר תחילה', 401) };
  return { sess };
}

// While admin_auth still holds the 'NEEDS_INIT' sentinel the master admin has
// no real password: the only way in is the published bootstrap password. These
// guards keep that session off the admin API, but it is NOT sandboxed: endpoints
// that use loadSession/requireRead (identity-*, change-password, read-only
// views) stay reachable, and anyone holding the bootstrap password can set the
// password themselves. The window is closed by setting a real password
// promptly; change-password then drops the other master-admin sessions and any
// recovery address registered meanwhile.
// loadSession reports adminUnset (1) in that state. Only a master-admin session is held back: apartment-
// admins and owner-admins authenticated with their own credentials, so refusing
// them would lock real users out without closing anything.
export function mustSetAdminPassword(sess) {
  return isMasterAdmin(sess) && !!sess.adminUnset;
}

function bootstrapBlock(sess) {
  if (mustSetAdminPassword(sess)) {
    return { error: error('יש להגדיר סיסמת מנהל לפני המשך', 403, { reason: 'password_change_required' }) };
  }
  return null;
}

export async function requireAdmin(env, request) {
  const r = await requireSession(env, request);
  if (r.error) return r;
  if (r.sess.role !== 'admin') return { error: error('פעולה זו דורשת הרשאת מנהל', 403) };
  const blocked = bootstrapBlock(r.sess);
  if (blocked) return blocked;
  return r;
}

// The master admin: role 'admin' with NO apartment and NO owner behind the
// session. Apartment-admins carry an apartmentId; owner-admins carry
// apartmentId null but an ownerId and userKind 'owner'. userKind is consulted
// as well as ownerId because deleting an owner can cascade their
// session_owner row away and leave an orphaned session whose ownerId reads
// null while its stored role is still 'admin'.
// Mirrored client-side as isMasterSession in public/assets/js/doc-export.js to
// decide whether to show the documents-export button. Keep them in step;
// test/doc-export.test.js evaluates both against the same fixtures.
export function isMasterAdmin(sess) {
  return !!sess && sess.role === 'admin' && !sess.apartmentId && !sess.ownerId && sess.userKind !== 'owner';
}

export async function requireMasterAdmin(env, request) {
  const r = await requireSession(env, request);
  if (r.error) return r;
  if (!isMasterAdmin(r.sess)) return { error: error('אין הרשאה', 403) };
  const blocked = bootstrapBlock(r.sess);
  if (blocked) return blocked;
  return r;
}

// Tenants are read-only on most resources. Admin = full access.
export async function requireRead(env, request) {
  return requireSession(env, request);
}

// May this session act for `apartmentId`? Admins: any. A tenant/apartment
// session: its own apartment. An owner session carries apartmentId null (one
// owner may hold several apartments), so it is checked against
// apartment_owner_link for exactly the apartment asked about.
export async function sessionCanActForApartment(db, sess, apartmentId) {
  if (!sess || !apartmentId) return false;
  if (sess.role === 'admin') return true;
  if (sess.apartmentId && sess.apartmentId === apartmentId) return true;
  if (!sess.ownerId) return false;
  const row = await db.prepare(
    'SELECT 1 FROM apartment_owner_link WHERE apartment_id = ? AND owner_id = ?'
  ).bind(apartmentId, sess.ownerId).first();
  return !!row;
}

// SQL fragment limiting a query on `apartment_id` to the apartments a
// non-admin session may act for: its own apartment, plus every apartment
// linked to its owner. Null bindings never equal anything in SQL, so a session
// with neither yields no rows (never all). Admin: null (no restriction).
export function apartmentScope(sess, column = 'apartment_id') {
  if (sess && sess.role === 'admin') return null;
  return {
    sql: `(${column} = ? OR ${column} IN (SELECT apartment_id FROM apartment_owner_link WHERE owner_id = ?))`,
    params: [sess?.apartmentId ?? null, sess?.ownerId ?? null],
  };
}
