// SESSION_SECRET access. There is deliberately NO fallback value: a published
// constant would let anyone forge session cookies and decrypt stored
// credentials on an instance that forgot to set the secret. Missing -> throw
// MissingSecretError, which the global middleware turns into a clean 500.

export class MissingSecretError extends Error {
  constructor() {
    super('SESSION_SECRET is not set');
    this.name = 'MissingSecretError';
  }
}

export const MISSING_SECRET_MESSAGE =
  'השרת אינו מוגדר כראוי: חסר הסוד SESSION_SECRET. מנהל המערכת צריך להגדיר אותו ב-Cloudflare Pages (Settings → Environment variables) ולפרוס מחדש.';

export function sessionSecret(env) {
  const s = env && env.SESSION_SECRET;
  if (typeof s !== 'string' || s.length === 0) throw new MissingSecretError();
  return s;
}

export function missingSecretResponse() {
  return new Response(JSON.stringify({ error: MISSING_SECRET_MESSAGE, reason: 'missing_session_secret' }), {
    status: 500,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
