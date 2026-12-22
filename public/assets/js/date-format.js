// Pure, import-free date formatting. Kept out of i18n.js because i18n.js reads
// localStorage/document at module scope and cannot load under `node --test`.
// Must stay byte-identical with demo/public/assets/js/date-format.js.
//
// A bare YYYY-MM-DD is read off the string, never parsed through
// new Date(iso): that treats it as UTC midnight and renders it in local time,
// shifting the day back anywhere west of Greenwich (2026-01-01 -> 31/12/2025).

const OPTS = { year: 'numeric', month: '2-digit', day: '2-digit' };
const BARE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;

// The decision "is this a bare calendar date?", exported so a test can pin the
// mechanism: on V8 the new Date fallback happens to render unpadded input
// identically, so output assertions alone cannot tell the two paths apart.
export const isBareDate = (iso) => BARE.test(String(iso));

export function fmtDateLogic(iso, lang) {
  if (!iso) return '—';
  const locale = lang === 'he' ? 'he-IL' : 'en-GB';
  const m = BARE.exec(String(iso));
  if (m) {
    const y = +m[1], mo = +m[2], d = +m[3];
    const probe = new Date(Date.UTC(y, mo - 1, d));
    // Reject rolled-over dates like 2026-13-45 or 2026-02-31.
    if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return '—';
    // Format the UTC calendar day in UTC so the local zone cannot shift it.
    return probe.toLocaleDateString(locale, { ...OPTS, timeZone: 'UTC' });
  }
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '—';
  return dt.toLocaleDateString(locale, OPTS);
}
