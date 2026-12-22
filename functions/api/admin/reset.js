// POST /api/admin/reset { confirm: 'I-AGREE-TO-WIPE' } — clears all data (master admin only).
// Also deletes every document's stored object (B2/R2/D1/Drive).

import { json, error, readJSON } from '../../lib/util.js';
import { requireMasterAdmin } from '../../lib/guard.js';
import { logAudit } from '../../lib/audit.js';
import { b2Delete, b2Available } from '../../lib/b2.js';
import { r2Delete } from '../../lib/r2.js';
import { getAccessToken, listFolderFiles, deleteFile, getDriveStatus } from '../../lib/drive.js';

// Tables a reset deliberately keeps: the admin's own way back in.
export const PRESERVED = new Set([
  'admin_auth',      // the admin's own password hash
  'admin_2fa',       // the admin's second factor
  'admin_recovery',  // the admin's recovery address
  'drive_config',    // the Google Drive integration
]);

// `settings` rows a reset keeps. Storage and email credentials live here, not
// in tables; wiping them leaves the instance unable to fetch documents or
// send email. Everything else describes this building and is wiped.
export const PRESERVED_SETTINGS = new Set([
  'building_name',
  'storage_provider', 'b2_key_id_enc', 'b2_key_id_iv', 'b2_application_key_enc',
  'b2_application_key_iv', 'b2_bucket_name', 'b2_endpoint',
  'resend_api_key_enc', 'resend_api_key_iv', 'tickets_admin_email', 'tickets_email_status',
]);

// The free plan allows 50 subrequests per request. Real cost, term by term:
//   requireMasterAdmin (session read, last-seen touch, secret)   up to 3
//   document enumeration                                   1
//   db.batch (the wipe)                                    1
//   first audit entry                                      1
//   one B2 availability check (hoisted out of the loop)    1
//   one b2_authorize_account (then cached)                 1
//   second audit entry, written BEFORE the Drive cleanup   1
//   = 9 fixed, plus 2 per object (b2Delete re-reads the settings row from D1,
//   then issues the delete fetch).
//   _middleware.js pruneExpiredSessions (fires on 1% of requests) 1
//   = 10 in the worst case, not 9.
// At MAX_OBJECT_DELETES = 18: 10 + 36 = 46 worst case (45 on the other 99%
// of requests), leaving 4 (5 usually) for the Drive cleanup
// (which is unbounded and best-effort, so it runs last). Objects past the cap
// are reported, not hidden.
export const MAX_OBJECT_DELETES = 18;

// Providers this loop deletes object-by-object. d1 blobs go with the batch and
// Drive files go with the Drive folder cleanup in the handler, so those two are
// 'skipped' (someone else's job). Any other provider is unknown: counted failed.
const LOOP_PROVIDERS = new Set(['b2', 'r2']);
const SKIP_PROVIDERS = new Set(['drive', 'd1']);

// Delete one stored object; resolves only when a delete was really issued and
// throws otherwise. b2Delete itself returns silently when the stored marker
// lacks "fileId|fileName", which would be counted as success, so the marker is
// checked here (string checks, no subrequest). Whether B2 credentials exist is
// checked ONCE by resetBuilding, not per object. (deleteDocBlob can't be used:
// it resolves via document_storage, which the wipe has already emptied, and it
// swallows errors.)
async function deleteObject(env, ref) {
  if (ref.storage === 'b2') {
    const i = (ref.r2Key || '').indexOf('|');
    if (i <= 0 || i === ref.r2Key.length - 1) throw new Error('malformed B2 marker');
    await b2Delete(env, ref.r2Key);
  } else if (ref.storage === 'r2') {
    if (!ref.r2Key) throw new Error('missing R2 key');
    await r2Delete(env, ref.r2Key);
  } else {
    throw new Error('unsupported provider ' + ref.storage);
  }
}

// Order matters under the 50-subrequest limit: (1) read every storage
// reference in ONE query, (2) run the authoritative database wipe and the
// audit entry, (3) only then delete objects best-effort from memory. Whatever
// the object deletions hit, the wipe has already happened.
// Returns { total, deleted, failed, skipped, notAttempted, remaining, enumerationFailed, message }.
// remaining = failed + notAttempted: objects still in storage whose keys are gone.
export async function resetBuilding(db, env, { deleteObj = deleteObject, audit = async () => {}, b2Ready = () => b2Available(env) } = {}) {
  let refs = [], enumerationFailed = false;
  try {
    const { results } = await db.prepare(
      `SELECT d.id AS id, COALESCE(ds.provider, 'drive') AS storage, ds.r2_key AS r2Key
         FROM documents d LEFT JOIN document_storage ds ON ds.document_id = d.id`
    ).all();
    refs = results || [];
  } catch (_) { enumerationFailed = true; }

  const keep = [...PRESERVED_SETTINGS];
  await db.batch([
    db.prepare('DELETE FROM committee_log'),
    db.prepare('DELETE FROM ticket_documents'),
    db.prepare('DELETE FROM ticket_comments'),
    db.prepare('DELETE FROM ticket_seen'),
    db.prepare('DELETE FROM tickets'),
    db.prepare('DELETE FROM other_income_documents'),
    db.prepare('DELETE FROM other_income_contact_link'),
    db.prepare('DELETE FROM other_income'),
    db.prepare('DELETE FROM infrastructure_expense_documents'),
    db.prepare('DELETE FROM infrastructure_payments'),
    db.prepare('DELETE FROM infrastructure_demands'),
    db.prepare('DELETE FROM infrastructure_expenses'),
    db.prepare('DELETE FROM expense_payment_frozen'),
    db.prepare('DELETE FROM expense_payment_documents'),
    db.prepare('DELETE FROM document_links'),
    db.prepare('DELETE FROM document_meta'),
    db.prepare('DELETE FROM document_storage'),
    db.prepare('DELETE FROM document_d1_blobs'),
    db.prepare('DELETE FROM documents'),
    db.prepare('DELETE FROM adjustment_payments'),
    db.prepare('DELETE FROM apartment_adjustments'),
    db.prepare('DELETE FROM receipts'),
    db.prepare('DELETE FROM reminders'),
    db.prepare('DELETE FROM resend_verification'),
    db.prepare('DELETE FROM owner_admins'),
    db.prepare('DELETE FROM expense_payments'),
    db.prepare('DELETE FROM expense_auto_extend'),
    db.prepare('DELETE FROM expense_default_method'),
    db.prepare('DELETE FROM expense_contact_link'),
    db.prepare('DELETE FROM expense_subtype'),
    db.prepare('DELETE FROM expense_rates'),
    db.prepare('DELETE FROM expenses'),
    db.prepare('DELETE FROM contact_phones'),
    db.prepare('DELETE FROM contact_bank_details'),
    db.prepare('DELETE FROM contacts'),
    db.prepare('DELETE FROM payments'),
    db.prepare('DELETE FROM vaad_member_link'),
    db.prepare('DELETE FROM vaad_members'),
    db.prepare('DELETE FROM apartment_owner_link'),
    db.prepare('DELETE FROM apartment_owner_auth'),
    db.prepare('DELETE FROM apartment_owner_recovery'),
    db.prepare('DELETE FROM apartment_owner_password_reset_tokens'),
    db.prepare('DELETE FROM owner_recovery'),
    db.prepare('DELETE FROM owner_password_reset_tokens'),
    db.prepare('DELETE FROM owner_phones'),
    db.prepare('DELETE FROM session_owner'),
    db.prepare('DELETE FROM session_user_kind'),
    db.prepare('DELETE FROM user_password_secrets'),
    db.prepare('DELETE FROM apartment_occupancy'),
    db.prepare('DELETE FROM apartment_email'),
    db.prepare('DELETE FROM apartment_admins'),
    db.prepare('DELETE FROM apartment_recovery'),
    db.prepare('DELETE FROM apartment_password_reset_tokens'),
    db.prepare('DELETE FROM password_reset_tokens'),
    db.prepare('DELETE FROM apartment_asset'),
    db.prepare('DELETE FROM apartment_fee_history'),
    db.prepare('DELETE FROM apartment_monthly_fee_overrides'),
    db.prepare('DELETE FROM owners'),
    db.prepare('DELETE FROM apartments'),
    db.prepare('DELETE FROM apartment_count_history'),
    db.prepare('DELETE FROM monthly_fee_history'),
    db.prepare('DELETE FROM sqm_rate_history'),
    db.prepare('DELETE FROM sessions'),
    db.prepare('DELETE FROM login_attempts'),
    db.prepare('DELETE FROM oauth_state'),
    db.prepare('DELETE FROM identity_oauth_state'),
    db.prepare('DELETE FROM audit_log'),
    db.prepare(`DELETE FROM settings WHERE key NOT IN (${keep.map(() => '?').join(',')})`).bind(...keep),
    db.prepare("INSERT OR IGNORE INTO apartment_count_history (id, effective_from, count) VALUES ('seed-1', date('now'), 9)"),
    db.prepare("INSERT OR IGNORE INTO monthly_fee_history (id, effective_from, amount) VALUES ('seed-1', date('now'), 280)"),
  ]);

  try { await audit({ enumerationFailed, total: refs.length }); } catch (_) { /* the wipe is done; never skip object cleanup over a log row */ }

  const todo = refs.filter(r => LOOP_PROVIDERS.has(r.storage));
  const skipped = refs.filter(r => SKIP_PROVIDERS.has(r.storage)).length;
  const unknown = refs.length - todo.length - skipped; // unrecognised provider: nobody handles it
  const attempt = todo.slice(0, MAX_OBJECT_DELETES);

  // One availability check for the whole loop; if B2 can't be reached every
  // B2 ref fails with no per-object subrequest spent.
  let b2Ok = true;
  if (attempt.some(r => r.storage === 'b2')) {
    try { b2Ok = !!(await b2Ready()); } catch (_) { b2Ok = false; }
  }
  let deleted = 0, failed = unknown;
  for (const ref of attempt) {
    if (ref.storage === 'b2' && !b2Ok) { failed++; continue; }
    try { await deleteObj(env, ref); deleted++; } catch (_) { failed++; }
  }
  const notAttempted = todo.length - attempt.length;
  const remaining = failed + notAttempted;
  const parts = [];
  if (remaining) parts.push(`${remaining} stored object(s) remain and their keys are gone; empty the storage bucket (e.g. from the B2 console) to finish.`);
  if (!b2Ok) parts.push('B2 credentials were unavailable, so no B2 object was deleted.');
  if (enumerationFailed) parts.push('The document list could not be read, so stored objects were not deleted; empty the storage bucket manually.');
  return { total: refs.length, deleted, failed, skipped, notAttempted, remaining, enumerationFailed, message: parts.join(' ') || null };
}

export const onRequestPost = async ({ request, env }) => {
  const r = await requireMasterAdmin(env, request); if (r.error) return r.error;
  let body; try { body = await readJSON(request); } catch { return error('בקשה לא תקינה'); }
  if (body.confirm !== 'I-AGREE-TO-WIPE') return error('הפעולה לא אושרה', 400);
  const db = env.DB;

  const label = r.sess.userLabel;
  const summary = await resetBuilding(db, env, {
    audit: (meta) => logAudit(db, request, { event: 'system_reset', role: 'admin', userLabel: label, success: true, meta }),
  });

  // The durable record of what the wipe did. Written BEFORE the Drive cleanup,
  // which is unbounded and would be first to hit the subrequest limit.
  try {
    await logAudit(db, request, { event: 'system_reset_storage', role: 'admin', userLabel: label, success: summary.remaining === 0 && !summary.enumerationFailed, meta: { ...summary, driveCleanup: 'runs after this entry; outcome is in the response only' } });
  } catch (_) { /* ignore */ }

  // Best-effort: wipe Drive folder contents if connected (older instances).
  // Its outcome goes in the response so a failure is not invisible.
  const drive = { status: 'not_connected', filesDeleted: 0, filesFailed: 0 };
  try {
    const status = await getDriveStatus(db);
    if (status.connected && status.folderId) {
      const { accessToken, folderId } = await getAccessToken(db, env);
      const files = await listFolderFiles(accessToken, folderId);
      for (const f of files) {
        try { await deleteFile(accessToken, f.id); drive.filesDeleted++; } catch (_) { drive.filesFailed++; }
      }
      drive.status = drive.filesFailed ? 'partial' : 'ok';
    }
  } catch (_) { drive.status = 'failed'; }
  if (drive.status === 'failed' || drive.status === 'partial') {
    summary.message = [summary.message, 'Google Drive cleanup did not complete; remove remaining files from the Drive folder manually.'].filter(Boolean).join(' ');
  }

  return json({ ok: true, objects: summary, drive });
};
