// GET /api/auth/me — returns current session info, or 401 if not logged in.
// Anonymous callers get only non-sensitive capability flags.

import { json } from '../../lib/util.js';
import { loadSession } from '../../lib/session.js';
import { emailEnabled } from '../../lib/email.js';
import { mustSetAdminPassword } from '../../lib/guard.js';

export const onRequestGet = async ({ request, env }) => {
  const sess = await loadSession(env.DB, request, env);
  // System capability flag: true when the admin has configured the outgoing
  // email integration (Resend). The frontend uses this to conditionally
  // surface the email opt-in to residents — opt-in is meaningless if the
  // admin can't actually send anything.
  const emailIntegrationEnabled = emailEnabled(env);
  if (!sess) {
    return json({ loggedIn: false, emailEnabled: emailIntegrationEnabled });
  }
  // The master admin signed in with the bootstrap password has no real one
  // yet; the shell routes to a set-password screen instead of a dashboard
  // whose every call would 403.
  const mustSetPassword = mustSetAdminPassword(sess);
  return json({
    loggedIn: true,
    role: sess.role,
    apartmentId: sess.apartmentId,
    ownerId: sess.ownerId || null,
    userKind: sess.userKind || 'tenant',
    userLabel: sess.userLabel,
    expiresAt: sess.expiresAt,
    emailEnabled: emailIntegrationEnabled,
    ...(mustSetPassword ? { mustSetPassword: true } : {}),
  });
};
